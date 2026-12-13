use super::*;
use super::applications::Apartment;
use std::collections::HashMap;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToString};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, IPersistStream};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{CommandLineToArgvW, IShellLinkW, SHCreateMemStream, ShellLink};
use windows::core::{GUID, Interface, PCWSTR};

const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SCAN_BYTES: usize = 16 * 1024 * 1024;
const MAX_TASKS: usize = 64;
const MAX_ENTRIES: usize = 1024;
const MAX_STRING: usize = 32_768;
const SCAN_BUDGET: Duration = Duration::from_millis(750);
const JUMP_LIST_EXTENSION: &str = "customDestinations-ms";
const LINK_CLASS: [u8; 16] = [1, 0x14, 2, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46];
const TITLE: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xf29f85e0_4ff9_1068_ab91_08002b27b3d9),
    pid: 2,
};
const APP_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
    pid: 5,
};

#[derive(Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct JumpListTask {
    pub id: String,
    source_name: String,
    title: String,
    description: String,
    icon_path: String,
    icon_index: i32,
    #[serde(skip)]
    pub(super) program: String,
    #[serde(skip)]
    pub(super) args: String,
    #[serde(skip)]
    pub(super) working_directory: String,
}

#[derive(Default, Serialize)]
struct JumpListRead {
    tasks: Vec<JumpListTask>,
    #[serde(skip)]
    diagnostics: Vec<String>,
}

pub(super) enum TaskRequest {
    List(String),
    Execute { target: String, task_id: String, source_name: String },
}

pub(super) enum TaskResponse {
    List {
        frame: Vec<u8>,
        diagnostics: Vec<String>,
    },
    Execute(String, JumpListTask),
}

pub(super) struct PendingRead {
    id: Option<u32>,
    execute: bool,
    deadline: Instant,
    result: std::sync::mpsc::Receiver<Result<TaskResponse>>,
    pub finished: bool,
}

impl PendingRead {
    pub(super) fn start(
        id: u32,
        deadline: Instant,
        session: String,
        request: TaskRequest,
        wake: Arc<Event>,
    ) -> Result<Self> {
        let execute = matches!(request, TaskRequest::Execute { .. });
        let (sender, result) = channel();
        thread::Builder::new()
            .name("desktop-jump-list".into())
            .spawn(move || {
                let outcome = (|| {
                    let _apartment = Apartment::start()?;
                    match request {
                        TaskRequest::List(target) => {
                            let read = read_tasks(&target, &session)?;
                            let frame = crate::snapshot::reply(id, &read)
                                .map_err(|_| "Jump List 任务列表超过传输上限。")?;
                            Ok(TaskResponse::List {
                                frame,
                                diagnostics: read.diagnostics,
                            })
                        }
                        TaskRequest::Execute {
                            target,
                            task_id,
                            source_name,
                        } => read_task(&target, &session, &task_id, &source_name)
                            .map(|task| TaskResponse::Execute(target, task)),
                    }
                })();
                let _ = sender.send(outcome);
                if let Err(error) = wake.set() {
                    let _ = writeln!(io::stderr(), "notify Jump List response: {error}");
                }
            })
            .map_err(|error| format!("启动 Jump List 读取失败: {error}"))?;
        Ok(Self {
            id: Some(id),
            execute,
            deadline,
            result,
            finished: false,
        })
    }

    pub(super) fn cancel_execution(&mut self) -> Option<u32> {
        if self.execute { self.id.take() } else { None }
    }

    pub(super) fn poll(&mut self) -> Option<(u32, Instant, Result<TaskResponse>)> {
        let result = match self.result.try_recv() {
            Ok(result) => Some(result),
            Err(TryRecvError::Disconnected) => Some(Err("Jump List 读取意外结束。".into())),
            Err(TryRecvError::Empty) => None,
        };
        self.finished = result.is_some();
        let expired = Instant::now() >= self.deadline;
        if result.is_none() && !expired {
            return None;
        }
        let id = self.id.take()?;
        let result = if expired { Err("Jump List 读取超时，请重新打开菜单。".into()) } else { result? };
        Some((id, self.deadline, result))
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, size: usize) -> Result<&'a [u8]> {
        let end = self.offset.checked_add(size).ok_or("Jump List 长度溢出")?;
        let value = self
            .bytes
            .get(self.offset..end)
            .ok_or("Jump List 数据不完整")?;
        self.offset = end;
        Ok(value)
    }

    fn word(&mut self) -> Result<usize> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()) as usize)
    }

    fn dword(&mut self) -> Result<usize> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()) as usize)
    }

    fn link(&mut self) -> Result<&'a [u8]> {
        if self.take(16)? != LINK_CLASS {
            return Err("Jump List 包含不支持的链接类型".into());
        }
        let start = self.offset;
        if self.dword()? != 0x4c || self.take(16)? != LINK_CLASS {
            return Err("Jump List 快捷方式头无效".into());
        }
        let flags = self.dword()?;
        self.take(0x4c - 24)?;
        if flags & 1 != 0 {
            let size = self.word()?;
            self.take(size)?;
        }
        if flags & 2 != 0 {
            let size = self.dword()?;
            self.take(size.checked_sub(4).ok_or("Jump List 路径块无效")?)?;
        }
        for flag in [4, 8, 16, 32, 64] {
            if flags & flag != 0 {
                let size = self.word()? * if flags & 0x80 != 0 { 2 } else { 1 };
                self.take(size)?;
            }
        }
        loop {
            let size = self.dword()?;
            if size == 0 {
                break;
            }
            if size < 8 {
                return Err("Jump List 扩展块无效".into());
            }
            self.take(size - 4)?;
        }
        Ok(&self.bytes[start..self.offset])
    }
}

fn wide_text(read: impl FnOnce(&mut [u16]) -> windows::core::Result<()>) -> Result<String> {
    let mut buffer = vec![0u16; MAX_STRING];
    read(&mut buffer).map_err(|error| error.to_string())?;
    let end = buffer
        .iter()
        .position(|value| *value == 0)
        .ok_or("Jump List 文本超过限制")?;
    String::from_utf16(&buffer[..end]).map_err(|_| "Jump List 文本编码无效".into())
}

fn property_text(store: &IPropertyStore, key: &PROPERTYKEY) -> String {
    let Ok(mut value) = (unsafe { store.GetValue(key) }) else {
        return String::new();
    };
    let text = wide_text(|buffer| unsafe { PropVariantToString(&value, buffer) });
    let _ = unsafe { PropVariantClear(&mut value) };
    text.unwrap_or_default()
}

fn contains_utf16(bytes: &[u8], value: &str) -> bool {
    let haystack = String::from_utf16_lossy(
        &bytes
            .chunks_exact(2)
            .map(|item| u16::from_le_bytes([item[0], item[1]]))
            .collect::<Vec<_>>(),
    );
    haystack.to_lowercase().contains(&value.to_lowercase())
}

fn truncate_utf16(text: &str, limit: usize) -> String {
    let mut used = 0;
    for (index, character) in text.char_indices() {
        used += character.len_utf16();
        if used > limit {
            return text[..index].to_owned();
        }
    }
    text.to_owned()
}

fn parse_task(bytes: &[u8], target: &str) -> Result<Option<JumpListTask>> {
    let link: IShellLinkW = unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
        .map_err(|error| error.to_string())?;
    let stream = unsafe { SHCreateMemStream(Some(bytes)) }.ok_or("创建快捷方式流失败")?;
    let persist: IPersistStream = link.cast().map_err(|error| error.to_string())?;
    unsafe { persist.Load(&stream) }.map_err(|error| error.to_string())?;
    // 只读取，不调用 Resolve，避免修复快捷方式、网络寻址或打开系统对话框。
    let app_target = target.strip_prefix("shell:appsfolder\\");
    let mut program = String::new();
    if app_target.is_none() {
        program =
            wide_text(|buffer| unsafe { link.GetPath(buffer, null_mut(), 0) }).unwrap_or_default();
        let normalized = normalize_target(&program);
        if normalized != target
            || !Path::new(&program).is_absolute()
            || !normalized.ends_with(".exe")
        {
            return Ok(None);
        }
        if !Path::new(&program).is_file() {
            return Err("Jump List 目标程序不存在".into());
        }
    }

    let store: IPropertyStore = link.cast().map_err(|error| error.to_string())?;
    if let Some(app_id_target) = app_target {
        let app_id = property_text(&store, &APP_ID);
        if if app_id.is_empty() { !contains_utf16(bytes, app_id_target) } else { normalize_target(&app_id) != app_id_target } {
            return Ok(None);
        }
        let launch_target = if app_id.is_empty() {
            app_id_target
        } else {
            &app_id
        };
        program = format!("shell:AppsFolder\\{launch_target}");
    }
    let description =
        wide_text(|buffer| unsafe { link.GetDescription(buffer) }).unwrap_or_default();
    let title = property_text(&store, &TITLE);
    let title = if title.trim().is_empty() {
        description.trim()
    } else {
        title.trim()
    };
    if title.is_empty() {
        return Ok(None);
    }
    let args = wide_text(|buffer| unsafe { link.GetArguments(buffer) })?;
    let working_directory = if app_target.is_some() { String::new() } else {
        wide_text(|buffer| unsafe { link.GetWorkingDirectory(buffer) })?
    };
    let mut icon_index = 0;
    let mut icon_path =
        wide_text(|buffer| unsafe { link.GetIconLocation(buffer, &mut icon_index) })
            .unwrap_or_default();
    if app_target.is_some() {
        icon_index = 0;
        icon_path = explorer_program();
    }
    if icon_path.is_empty() {
        icon_index = 0;
        icon_path = program.clone();
    }
    Ok(Some(JumpListTask {
        id: String::new(),
        source_name: String::new(),
        title: truncate_utf16(title, 255),
        description: description.chars().take(1024).collect(),
        icon_path,
        icon_index,
        program,
        args,
        working_directory,
    }))
}

fn parse_file(bytes: &[u8], target: &str, started: Instant) -> Result<Vec<JumpListTask>> {
    let mut reader = Reader { bytes, offset: 0 };
    if reader.dword()? != 2 {
        return Err("不支持的 Jump List 版本".into());
    }
    let categories = reader.dword()?;
    reader.take(4)?;
    if categories > 64 {
        return Err("Jump List 分类数量超过限制".into());
    }
    let mut tasks = Vec::new();
    let mut entries = 0;
    for _ in 0..categories {
        let kind = reader.dword()?;
        let count = match kind {
            0 => {
                let size = reader.word()? * 2;
                reader.take(size)?;
                reader.dword()?
            }
            1 => {
                reader.take(4)?;
                0
            }
            2 => reader.dword()?,
            _ => return Err("Jump List 包含未知分类".into()),
        };
        entries += count;
        if entries > MAX_ENTRIES || (kind == 2 && count > MAX_TASKS) {
            return Err("Jump List 条目数量超过限制".into());
        }
        for _ in 0..count {
            if started.elapsed() > SCAN_BUDGET {
                return Err("Jump List 读取超时".into());
            }
            let bytes = reader.link()?;
            if kind == 2 {
                if let Some(task) = parse_task(bytes, target)? {
                    tasks.push(task);
                }
            }
        }
        if reader.dword()? != 0xbabffbab {
            return Err("Jump List 分类结尾无效".into());
        }
    }
    if reader.offset != bytes.len() {
        return Err("Jump List 包含未解析的数据".into());
    }
    Ok(tasks)
}

fn task_key(task: &JumpListTask) -> (Vec<String>, u8) {
    let command = wide(&format!("task.exe {}", task.args));
    let mut count = 0;
    let argv = unsafe { CommandLineToArgvW(PCWSTR(command.as_ptr()), &mut count) };
    if argv.is_null() || !(1..=1024).contains(&count) {
        if !argv.is_null() {
            unsafe { LocalFree(argv.cast()) };
        }
        return (
            vec![task.program.clone(), task.title.clone(), task.args.clone()],
            0,
        );
    }
    let tokens = unsafe { std::slice::from_raw_parts(argv, count as usize) }
        .iter()
        .skip(1)
        .map(|token| unsafe { token.to_string() }.unwrap_or_default())
        .collect::<Vec<_>>();
    unsafe { LocalFree(argv.cast()) };
    let merge_profiles = Path::new(&task.program)
        .file_stem()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "brave" | "chrome" | "chromium" | "msedge" | "opera" | "vivaldi"
            )
        });
    let mut key = vec![
        normalize_target(&task.program),
        task.title.clone(),
        task.description.clone(),
    ];
    let mut preference = 2; // 优先无专用数据目录的任务，其次为数据目录仍存在的任务。
    let mut tokens = tokens.into_iter();
    while let Some(token) = tokens.next() {
        let lower = token.to_ascii_lowercase();
        let directory = if merge_profiles && lower == "--user-data-dir" {
            tokens.next()
        } else if merge_profiles && lower.starts_with("--user-data-dir=") {
            token.split_once('=').map(|(_, value)| value.to_owned())
        } else {
            key.push(token);
            continue;
        };
        preference = u8::from(directory.is_some_and(|value| Path::new(&value).is_dir()));
    }
    (key, preference)
}

fn jump_list_directory() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|app_data| {
        PathBuf::from(app_data).join("Microsoft\\Windows\\Recent\\CustomDestinations")
    })
}

fn is_jump_list_file(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case(JUMP_LIST_EXTENSION))
}

fn is_valid_source_name(name: &str) -> bool {
    name.encode_utf16().count() <= 255
        && !name.contains(['/', '\\', ':', '\0'])
        && is_jump_list_file(Path::new(name))
}

fn read_task_file(
    file: &Path,
    target: &str,
    started: Instant,
    total_bytes: &mut usize,
) -> Result<Vec<JumpListTask>> {
    let mut bytes = Vec::new();
    File::open(file)
        .map_err(|error| error.to_string())?
        .take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    *total_bytes += bytes.len();
    if bytes.len() > MAX_FILE_BYTES || *total_bytes > MAX_SCAN_BYTES {
        return Err("Jump List 文件大小超过限制".into());
    }

    let mut tasks = parse_file(&bytes, target, started)?;
    if !tasks.is_empty() {
        let source_name = file
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| is_valid_source_name(name))
            .ok_or("Jump List 来源文件名无效")?;
        for task in &mut tasks {
            source_name.clone_into(&mut task.source_name);
        }
    }
    Ok(tasks)
}

fn task_scope(target: &str, session: &str) -> DefaultHasher {
    let mut scope = DefaultHasher::new();
    session.hash(&mut scope);
    target.hash(&mut scope);
    scope
}

fn task_id(task: &JumpListTask, scope: &DefaultHasher) -> String {
    let mut revision = scope.clone();
    task.hash(&mut revision);
    format!("{:016x}", revision.finish())
}

pub(super) fn read_task(
    target: &str,
    session: &str,
    id: &str,
    source_name: &str,
) -> Result<JumpListTask> {
    if !is_valid_source_name(source_name)
        || id.len() != 16
        || !id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Jump List 任务引用无效".into());
    }
    let directory = jump_list_directory().ok_or("Jump List 目录不可用")?;
    let target = normalize_target(target);
    let mut read_bytes = 0;
    let tasks = read_task_file(
        &directory.join(source_name),
        &target,
        Instant::now(),
        &mut read_bytes,
    )
    .map_err(|error| format!("Jump List 任务已失效，请重新打开菜单。{error}"))?;
    let scope = task_scope(&target, session);
    tasks
        .into_iter()
        .find_map(|mut task| {
            task.id = task_id(&task, &scope);
            (task.id == id).then_some(task)
        })
        .ok_or_else(|| "Jump List 任务已失效，请重新打开菜单。".into())
}

fn read_tasks(target: &str, session: &str) -> Result<JumpListRead> {
    let mut result = JumpListRead::default();
    let target = normalize_target(target);
    if !target.starts_with("shell:appsfolder\\") && !Path::new(&target).is_file() {
        return Err("Jump List 目标程序不存在。".into());
    }
    let directory = jump_list_directory().ok_or("Jump List 目录不可用")?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(result),
        Err(error) => return Err(format!("打开 Jump List 目录失败: {error}")),
    };
    let started = Instant::now();
    let mut files = Vec::new();
    for entry in entries {
        if started.elapsed() > SCAN_BUDGET {
            return Err("Jump List 枚举超时".into());
        }
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if is_jump_list_file(&path) {
            let modified = entry.metadata().and_then(|metadata| metadata.modified()).ok();
            files.push((modified, path));
        }
    }
    files.sort_unstable_by(|(left_time, left_path), (right_time, right_path)| {
        right_time.cmp(left_time).then_with(|| left_path.cmp(right_path))
    });
    let mut total_bytes = 0;
    let mut positions = HashMap::<Vec<String>, (usize, u8)>::new();
    for (_, file) in files {
        if started.elapsed() > SCAN_BUDGET {
            return Err("Jump List 读取超时".into());
        }
        match read_task_file(&file, &target, started, &mut total_bytes) {
            Ok(tasks) => {
                for task in tasks {
                    let (key, preference) = task_key(&task);
                    match positions.entry(key) {
                        std::collections::hash_map::Entry::Occupied(mut entry) => {
                            let (index, previous) = entry.get_mut();
                            if preference > *previous {
                                result.tasks[*index] = task;
                                *previous = preference;
                            }
                        }
                        std::collections::hash_map::Entry::Vacant(entry) => {
                            if result.tasks.len() == MAX_TASKS {
                                return Err("Jump List 任务数量超过限制".into());
                            }
                            entry.insert((result.tasks.len(), preference));
                            result.tasks.push(task);
                        }
                    }
                }
            }
            Err(error) if result.diagnostics.len() < 16 => {
                let name = file.file_name().unwrap_or_default().to_string_lossy();
                result.diagnostics.push(format!("{name}: {error}").chars().take(512).collect());
            }
            Err(_) => {}
        }
        if total_bytes > MAX_SCAN_BYTES {
            return Err("Jump List 扫描大小超过限制".into());
        }
    }
    let scope = task_scope(&target, session);
    for task in &mut result.tasks {
        task.id = task_id(task, &scope);
    }
    Ok(result)
}
