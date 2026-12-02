#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <commctrl.h>
#include <ocidl.h>
#include <olectl.h>
#include <xamlom.h>
#include <windows.ui.xaml.hosting.desktopwindowxamlsource.h>
#undef GetCurrentTime
#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.UI.h>
#include <winrt/Windows.UI.Core.h>
#include <winrt/Windows.UI.Xaml.h>
#include <winrt/Windows.UI.Xaml.Controls.h>
#include <winrt/Windows.UI.Xaml.Data.h>
#include <winrt/Windows.UI.Xaml.Hosting.h>
#include <winrt/Windows.UI.Xaml.Media.h>
#include <winrt/Windows.UI.Xaml.Shapes.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>
#include "shared-state.h"

namespace {
namespace wf = winrt::Windows::Foundation;
namespace xaml = winrt::Windows::UI::Xaml;
namespace media = xaml::Media;
using spirit_tray::SharedState;
using Inspectable = wf::IInspectable;

// A private TAP class, instantiated directly by XAML diagnostics without registration.
constexpr CLSID tap_class = SPIRIT_TRAY_CLASS;
constexpr wchar_t mapping_prefix[] = L"Local\\SpiritAgentTrayStyle-";
constexpr wchar_t attach_message[] = L"SpiritAgent.TrayStyle.Attach.v3";
HMODULE module_handle = nullptr;
std::mutex session_mutex;

struct Handle {
    HANDLE value = nullptr;
    Handle() = default;
    explicit Handle(HANDLE handle) : value(handle) {}
    Handle(Handle const&) = delete;
    Handle& operator=(Handle const&) = delete;
    ~Handle() { if (value) CloseHandle(value); }
};

HRESULT last_error() noexcept {
    auto error = GetLastError();
    return HRESULT_FROM_WIN32(error ? error : ERROR_GEN_FAILURE);
}

bool valid_mapping_name(std::wstring const& name) {
    std::wstring_view value(name);
    std::wstring_view prefix(mapping_prefix);
    if (!value.starts_with(prefix) || value.size() <= prefix.size() || value.size() > 200) return false;
    return std::all_of(value.begin() + prefix.size(), value.end(), [](wchar_t c) {
        return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') ||
            (c >= L'0' && c <= L'9') || c == L'-' || c == L'_';
    });
}

bool is_taskbar(HWND window, DWORD pid) {
    DWORD owner = 0;
    GetWindowThreadProcessId(window, &owner);
    wchar_t name[64]{};
    return IsWindow(window) && owner == pid && GetAncestor(window, GA_ROOT) == window &&
        GetClassNameW(window, name, ARRAYSIZE(name)) &&
        (wcscmp(name, L"Shell_TrayWnd") == 0 || wcscmp(name, L"Shell_SecondaryTrayWnd") == 0);
}

std::uint64_t creation_time(HANDLE process) {
    FILETIME created{}, exited{}, kernel{}, user{};
    winrt::check_bool(GetProcessTimes(process, &created, &exited, &kernel, &user));
    return (std::uint64_t(created.dwHighDateTime) << 32) | created.dwLowDateTime;
}

struct Session {
    Handle mapping;
    SharedState* state = nullptr;
    Handle host;
    std::wstring name;
    DWORD host_pid = 0;
    DWORD explorer_pid = 0;
    std::uint64_t host_created = 0;
    HWND taskbar = nullptr;
    std::atomic<DWORD> writer_thread{0};

    explicit Session(std::wstring const& mapping_name, DWORD expected_pid) : name(mapping_name) {
        winrt::check_bool(valid_mapping_name(name));
        mapping.value = OpenFileMappingW(FILE_MAP_READ | FILE_MAP_WRITE, FALSE, name.c_str());
        winrt::check_bool(mapping.value != nullptr);
        state = static_cast<SharedState*>(MapViewOfFile(mapping.value, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, sizeof(SharedState)));
        winrt::check_bool(state != nullptr);
        if (state->magic != spirit_tray::state_magic || state->version != spirit_tray::state_version ||
            state->explorer_pid != expected_pid || !state->host_pid || !state->host_created ||
            (state->dark != 0 && state->dark != 1)) {
            UnmapViewOfFile(state);
            state = nullptr;
            winrt::throw_hresult(E_INVALIDARG);
        }
        host_pid = state->host_pid;
        explorer_pid = state->explorer_pid;
        host_created = state->host_created;
        taskbar = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(state->taskbar));
        try {
            winrt::check_bool(is_taskbar(taskbar, explorer_pid));
            host.value = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, host_pid);
            winrt::check_bool(host.value != nullptr);
            winrt::check_bool(creation_time(host.value) == host_created);
            DWORD explorer_session = 0, host_session = 0;
            winrt::check_bool(ProcessIdToSessionId(explorer_pid, &explorer_session));
            winrt::check_bool(ProcessIdToSessionId(host_pid, &host_session));
            winrt::check_bool(explorer_session == host_session);
            winrt::check_bool(WaitForSingleObject(host.value, 0) == WAIT_TIMEOUT);
        } catch (...) {
            UnmapViewOfFile(state);
            state = nullptr;
            throw;
        }
    }

    ~Session() { if (state) UnmapViewOfFile(state); }

    bool owns_state() const noexcept {
        return state->magic == spirit_tray::state_magic && state->version == spirit_tray::state_version &&
            state->host_pid == host_pid && state->host_created == host_created &&
            state->explorer_pid == explorer_pid && state->taskbar == reinterpret_cast<std::uintptr_t>(taskbar);
    }

    bool live() const noexcept {
        if (!owns_state() || !is_taskbar(taskbar, explorer_pid) ||
            WaitForSingleObject(host.value, 0) != WAIT_TIMEOUT) return false;
        auto beat = static_cast<ULONGLONG>(InterlockedCompareExchange64(
            reinterpret_cast<volatile LONG64*>(&state->heartbeat_tick), 0, 0));
        auto now = GetTickCount64();
        return beat <= now && now - beat <= 10'000;
    }

    bool active() const noexcept {
        return live() && InterlockedCompareExchange(&state->active, 0, 0) == 1;
    }

    LONG progress() const noexcept {
        return InterlockedCompareExchange(&state->progress, 0, 0);
    }

    void mark(LONG flags) const noexcept { InterlockedOr(&state->progress, flags); }

    void publish(LONG status, HRESULT error = S_OK, std::uint32_t count = 0) const noexcept {
        if (!owns_state()) return;
        if (status == 1 || status == spirit_tray::root_lost) {
            // A layout tick cannot reverse a failure or restoration published concurrently.
            auto previous = InterlockedCompareExchange(&state->status, 0, 0);
            if ((previous != 0 && previous != 1) || !active()) return;
            if (count) InterlockedExchange(reinterpret_cast<volatile LONG*>(&state->fill_count), static_cast<LONG>(count));
            if (FAILED(error)) InterlockedCompareExchange(&state->error, error, S_OK);
            InterlockedCompareExchange(&state->status, status, previous);
            return;
        }
        if (status >= 0 || count) InterlockedExchange(reinterpret_cast<volatile LONG*>(&state->fill_count), static_cast<LONG>(count));
        InterlockedExchange(&state->error, error);
        InterlockedExchange(&state->status, status);
    }
};

struct PlacementTarget {
    LONG x;
    LONG y;
    LONG width;
    LONG height;
    LONG dpi;
    LONG sequence;
};

struct PlacementGuard {
    std::shared_ptr<Session> owner;
    Handle mapping;
    spirit_tray::PlacementState* state = nullptr;
    UINT_PTR timer = 0;

    explicit PlacementGuard(std::shared_ptr<Session> const& lease) : owner(lease) {
        auto name = owner->name + L"-placement";
        mapping.value = OpenFileMappingW(FILE_MAP_READ | FILE_MAP_WRITE, FALSE, name.c_str());
        winrt::check_bool(mapping.value != nullptr);
        state = static_cast<spirit_tray::PlacementState*>(MapViewOfFile(mapping.value,
            FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, sizeof(spirit_tray::PlacementState)));
        winrt::check_bool(state != nullptr);
        if (!owns_state()) {
            UnmapViewOfFile(state);
            state = nullptr;
            winrt::throw_hresult(E_INVALIDARG);
        }
    }

    ~PlacementGuard() { if (state) UnmapViewOfFile(state); }

    bool owns_state() const noexcept {
        return owner->owns_state() && state->magic == spirit_tray::placement_magic &&
            state->version == spirit_tray::placement_version && state->host_pid == owner->host_pid &&
            state->explorer_pid == owner->explorer_pid && state->host_created == owner->host_created &&
            state->taskbar == reinterpret_cast<std::uintptr_t>(owner->taskbar);
    }

    void publish(LONG status, HRESULT error = S_OK) const noexcept {
        if (!owns_state()) return;
        InterlockedExchange(&state->error, error);
        InterlockedExchange(&state->status, status);
    }

    bool enabled() const noexcept {
        return owns_state() && owner->active() && InterlockedCompareExchange(&state->status, 0, 0) == 1 &&
            InterlockedCompareExchange(&state->enabled, 0, 0) == 1;
    }

    std::optional<PlacementTarget> target() {
        if (!enabled()) return std::nullopt;
        for (int attempt = 0; attempt < 4; ++attempt) {
            auto sequence = InterlockedCompareExchange(&state->sequence, 0, 0);
            if (sequence & 1) continue;
            auto read = [](LONG& value) { return InterlockedCompareExchange(&value, 0, 0); };
            PlacementTarget next{read(state->x), read(state->y), read(state->width), read(state->height), read(state->dpi), sequence};
            auto complete = InterlockedCompareExchange(&state->sequence, 0, 0);
            if (sequence != complete || (complete & 1)) continue;
            if (!enabled()) return std::nullopt;
            if (next.x < -1'000'000 || next.x > 1'000'000 || next.y < -1'000'000 || next.y > 1'000'000 ||
                next.width <= 0 || next.width > 65'536 || next.height <= 0 || next.height > 65'536 ||
                next.dpi < 48 || next.dpi > 960) winrt::throw_hresult(E_INVALIDARG);
            return next;
        }
        return std::nullopt;
    }
};

thread_local std::unordered_map<HWND, std::shared_ptr<PlacementGuard>> placement_guards;
LRESULT CALLBACK placement_proc(HWND, UINT, WPARAM, LPARAM, UINT_PTR, DWORD_PTR) noexcept;

void remove_placement_guard(std::shared_ptr<PlacementGuard> const& guard, bool destroyed = false) noexcept {
    auto window = guard->owner->taskbar;
    auto id = reinterpret_cast<UINT_PTR>(placement_proc);
    if (!RemoveWindowSubclass(window, placement_proc, id) && !destroyed) {
        guard->publish(-1, last_error());
        return;
    }
    if (guard->timer) KillTimer(window, guard->timer);
    auto existing = placement_guards.find(window);
    if (existing != placement_guards.end() && existing->second == guard) placement_guards.erase(existing);
    if (InterlockedCompareExchange(&guard->state->status, 0, 0) >= 0) guard->publish(0);
}

void CALLBACK placement_timer(HWND window, UINT, UINT_PTR, DWORD) noexcept {
    auto existing = placement_guards.find(window);
    if (existing == placement_guards.end()) return;
    auto guard = existing->second;
    if (!guard->owns_state() || !guard->owner->active() || InterlockedCompareExchange(&guard->state->status, 0, 0) < 0) {
        remove_placement_guard(guard);
    }
}

LRESULT CALLBACK placement_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam, UINT_PTR, DWORD_PTR) noexcept {
    auto existing = placement_guards.find(window);
    if (existing == placement_guards.end()) return DefSubclassProc(window, message, wparam, lparam);
    auto guard = existing->second;
    if (message == WM_NCDESTROY) {
        remove_placement_guard(guard, true);
        return DefSubclassProc(window, message, wparam, lparam);
    }
    auto position = message == WM_WINDOWPOSCHANGING && lparam ? reinterpret_cast<WINDOWPOS*>(lparam) : nullptr;
    // Explorer may replace WINDOWPOS while processing the message; constrain its final result.
    auto result = DefSubclassProc(window, message, wparam, lparam);
    if (!position || position->hwnd != window || (position->flags & SWP_NOMOVE)) return result;
    try {
        auto target = guard->target();
        if (!target) return result;
        struct DpiContext {
            DPI_AWARENESS_CONTEXT previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            ~DpiContext() { if (previous) SetThreadDpiAwarenessContext(previous); }
        } context;
        winrt::check_bool(context.previous != nullptr);
        RECT current{};
        winrt::check_bool(GetWindowRect(window, &current));
        if (current.right - current.left != target->width || current.bottom - current.top != target->height ||
            GetDpiForWindow(window) != static_cast<UINT>(target->dpi)) {
            return result;
        }
        if (!guard->enabled() || InterlockedCompareExchange(&guard->state->sequence, 0, 0) != target->sequence) return result;
        if (position->x != target->x || position->y != target->y) {
            position->x = target->x;
            position->y = target->y;
            InterlockedIncrement(reinterpret_cast<volatile LONG*>(&guard->state->corrections));
        }
    } catch (...) {
        guard->publish(-1, winrt::to_hresult());
    }
    return result;
}

void install_placement_guard(std::shared_ptr<Session> const& owner) {
    winrt::check_bool(GetWindowThreadProcessId(owner->taskbar, nullptr) == GetCurrentThreadId());
    winrt::check_bool(owner->active());
    auto existing = placement_guards.find(owner->taskbar);
    if (existing != placement_guards.end()) {
        if (existing->second->owner->name == owner->name) return;
        auto previous = existing->second;
        if (previous->owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_BUSY));
        remove_placement_guard(previous);
        if (placement_guards.contains(owner->taskbar)) winrt::throw_hresult(last_error());
    }
    auto guard = std::make_shared<PlacementGuard>(owner);
    if (GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(owner->taskbar)) != DPI_AWARENESS_PER_MONITOR_AWARE) {
        guard->publish(-1, E_NOTIMPL);
        winrt::throw_hresult(E_NOTIMPL);
    }
    // The callback outlives the injection hook, as does the XAML TAP in this module.
    static std::once_flag retain_module;
    try {
        std::call_once(retain_module, [] {
            HMODULE retained = nullptr;
            winrt::check_bool(GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                reinterpret_cast<LPCWSTR>(placement_proc), &retained));
        });
    } catch (...) {
        auto error = winrt::to_hresult();
        guard->publish(-1, error);
        winrt::throw_hresult(error);
    }
    auto id = reinterpret_cast<UINT_PTR>(placement_proc);
    placement_guards.emplace(owner->taskbar, guard);
    if (!SetWindowSubclass(owner->taskbar, placement_proc, id, 0)) {
        auto error = last_error();
        placement_guards.erase(owner->taskbar);
        guard->publish(-1, error);
        winrt::throw_hresult(error);
    }
    guard->timer = SetTimer(owner->taskbar, id, 250, placement_timer);
    if (!guard->timer) {
        auto error = last_error();
        guard->publish(-1, error);
        remove_placement_guard(guard);
        winrt::throw_hresult(error);
    }
    guard->publish(1);
}

using XamlSource = xaml::Hosting::DesktopWindowXamlSource;
using Dispatcher = winrt::Windows::UI::Core::CoreDispatcher;

struct CachedRoot {
    HWND taskbar = nullptr;
    winrt::weak_ref<XamlSource> source;
    winrt::weak_ref<Dispatcher> dispatcher;
};

CachedRoot cached_root;
std::weak_ptr<Session> current_session;

std::shared_ptr<Session> registered_session(std::wstring const& name) {
    std::lock_guard lock(session_mutex);
    auto owner = current_session.lock();
    if (!owner || owner->name != name || !owner->active()) {
        winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    }
    return owner;
}

bool source_matches(XamlSource const& source, HWND taskbar) {
    HWND window = nullptr;
    winrt::check_hresult(source.as<IDesktopWindowXamlSourceNative>()->get_WindowHandle(&window));
    return window && GetAncestor(window, GA_ROOT) == taskbar;
}

bool contains_taskbar(xaml::UIElement const& content) {
    if (!content) return false;
    std::vector<xaml::DependencyObject> pending{content};
    for (unsigned visited = 0; !pending.empty(); ++visited) {
        if (visited >= 8192) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_BUFFER_OVERFLOW));
        auto element = pending.back();
        pending.pop_back();
        if (winrt::get_class_name(element) == L"Taskbar.TaskbarFrame") return true;
        for (int i = 0, n = media::VisualTreeHelper::GetChildrenCount(element); i < n; ++i) {
            pending.push_back(media::VisualTreeHelper::GetChild(element, i));
        }
    }
    return false;
}

Inspectable saved_value(xaml::DependencyObject const& element, xaml::DependencyProperty const& property) {
    auto value = element.ReadLocalValue(property);
    if (value) {
        auto type = winrt::get_class_name(value);
        // Binding expressions are not assignable property values.
        if (type == L"Windows.UI.Xaml.Data.BindingExpression" || type == L"Windows.UI.Xaml.Data.BindingExpressionBase") {
            return element.GetValue(property);
        }
    }
    return value;
}

bool same_value(xaml::DependencyProperty const& property, Inspectable const& first, Inspectable const& second) {
    if (first == second) return true;
    if (!first || !second) return false;
    if (first == xaml::DependencyProperty::UnsetValue() || second == xaml::DependencyProperty::UnsetValue()) return false;
    if (property == xaml::FrameworkElement::WidthProperty() || property == xaml::FrameworkElement::HeightProperty() ||
        property == xaml::FrameworkElement::MinHeightProperty()) {
        return winrt::unbox_value<double>(first) == winrt::unbox_value<double>(second);
    }
    if (property == xaml::Controls::Grid::CornerRadiusProperty()) {
        return winrt::unbox_value<xaml::CornerRadius>(first) == winrt::unbox_value<xaml::CornerRadius>(second);
    }
    if (property == xaml::FrameworkElement::HorizontalAlignmentProperty()) {
        return winrt::unbox_value<xaml::HorizontalAlignment>(first) == winrt::unbox_value<xaml::HorizontalAlignment>(second);
    }
    if (property == xaml::FrameworkElement::VerticalAlignmentProperty()) {
        return winrt::unbox_value<xaml::VerticalAlignment>(first) == winrt::unbox_value<xaml::VerticalAlignment>(second);
    }
    if (property == xaml::FrameworkElement::RequestedThemeProperty()) {
        return winrt::unbox_value<xaml::ElementTheme>(first) == winrt::unbox_value<xaml::ElementTheme>(second);
    }
    if (property == xaml::UIElement::VisibilityProperty()) {
        return winrt::unbox_value<xaml::Visibility>(first) == winrt::unbox_value<xaml::Visibility>(second);
    }
    if (property == xaml::UIElement::RenderTransformProperty()) {
        auto left = first.try_as<media::TranslateTransform>();
        auto right = second.try_as<media::TranslateTransform>();
        return left && right && left.X() == right.X() && left.Y() == right.Y();
    }
    return false;
}

enum class PropertyRole { Style, BackgroundFill, TrayLayout };

struct Property : std::enable_shared_from_this<Property> {
    xaml::DependencyObject element{nullptr};
    xaml::DependencyProperty property{nullptr};
    Inspectable original{nullptr};
    Inspectable applied{nullptr};
    xaml::Data::Binding original_binding{nullptr};
    std::int64_t token = 0;
    bool writing = false;
    bool enabled = true;
    PropertyRole role;
    std::uint64_t seen = 0;
    std::weak_ptr<Session> owner;

    Property(xaml::DependencyObject const& target, xaml::DependencyProperty const& dp, Inspectable const& value,
        PropertyRole role, std::shared_ptr<Session> const& lease)
        : element(target), property(dp), applied(value), role(role), owner(lease) { remember(); }

    void remember() {
        original = saved_value(element, property);
        original_binding = nullptr;
        if (auto control = element.try_as<xaml::FrameworkElement>()) {
            if (auto expression = control.GetBindingExpression(property)) {
                original_binding = expression.ParentBinding();
            }
        }
    }

    bool write() {
        auto lease = owner.lock();
        if (!lease || !lease->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
        // Publish ownership before checking active again, so restoration cannot race a first write.
        InterlockedCompareExchange(reinterpret_cast<volatile LONG*>(&lease->state->fill_count), 1, 0);
        if (!lease->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
        if (same_value(property, element.GetValue(property), applied)) return false;
        writing = true;
        try {
            element.SetValue(property, applied);
            writing = false;
        } catch (...) {
            writing = false;
            throw;
        }
        return true;
    }

    void observe() {
        std::weak_ptr<Property> weak = shared_from_this();
        token = element.RegisterPropertyChangedCallback(property, [weak](auto const&, auto const&) {
            auto self = weak.lock();
            if (!self || self->writing || !self->enabled) return;
            try {
                auto value = saved_value(self->element, self->property);
                // Some theme notifications keep the local override in place.
                if (same_value(self->property, value, self->applied)) return;
                self->remember();
                if (auto lease = self->owner.lock(); lease && lease->active()) self->write();
            } catch (...) {
                if (auto owner = self->owner.lock()) owner->publish(-1, winrt::to_hresult());
            }
        });
    }

    void restore() {
        enabled = false;
        if (token) {
            element.UnregisterPropertyChangedCallback(property, token);
            token = 0;
        }
        if (original_binding) xaml::Data::BindingOperations::SetBinding(element, property, original_binding);
        else if (original == xaml::DependencyProperty::UnsetValue()) element.ClearValue(property);
        else element.SetValue(property, original);
    }
};

struct TrayRows {
    xaml::FrameworkElement tray;
    xaml::FrameworkElement button;
    xaml::FrameworkElement content;
    xaml::Controls::StackPanel text;
    xaml::Controls::TextBlock time;
    xaml::Controls::TextBlock date;
};

enum class TrayItemKind { Icons, Input, QuickSettings, Volume, Power, Clock, ShowDesktop };

TrayItemKind tray_item_kind(xaml::FrameworkElement const& item) {
    auto name = item.Name();
    auto type = winrt::get_class_name(item);
    if (name == L"NonActivatableStack" || type == L"SystemTray.InputIndicatorButton" ||
        type == L"SystemTray.IMEButton") return TrayItemKind::Input;
    if (name == L"ControlCenterButton" || type == L"SystemTray.NetworkButton") return TrayItemKind::QuickSettings;
    if (type == L"SystemTray.VolumeButton") return TrayItemKind::Volume;
    if (type == L"SystemTray.PowerButton") return TrayItemKind::Power;
    if (name == L"ShowDesktopStack" || type == L"SystemTray.ShowDesktopButton") return TrayItemKind::ShowDesktop;
    return TrayItemKind::Icons;
}

struct TrayItem {
    xaml::FrameworkElement element;
    TrayItemKind kind;
    double left = 0;
    double width = 0;
};

struct View;
thread_local std::shared_ptr<View> thread_view;

struct View : std::enable_shared_from_this<View> {
    std::unordered_map<InstanceHandle, XamlSource> sources;
    std::vector<std::shared_ptr<Property>> properties;
    std::shared_ptr<Session> owner;
    XamlSource selected{nullptr};
    xaml::FrameworkElement root{nullptr};
    xaml::DispatcherTimer timer{nullptr};
    std::vector<TrayRows> tray_rows;
    media::SolidColorBrush transparent{nullptr};
    media::SolidColorBrush bitmap_background{nullptr};
    winrt::event_token tick_token{}, layout_token{};
    bool dirty = true;
    bool claimed = false;
    bool cached_verified = false;
    LONG dark = -1;
    std::uint64_t generation = 0;
    std::uint64_t layout_generation = 0;
    ULONGLONG missing_since = 0;

    explicit View(std::shared_ptr<Session> lease) : owner(std::move(lease)) {}

    void start() {
        timer = xaml::DispatcherTimer();
        timer.Interval(std::chrono::milliseconds(250));
        std::weak_ptr<View> weak = shared_from_this();
        tick_token = timer.Tick([weak](auto const&, auto const&) {
            if (auto self = weak.lock()) self->tick();
        });
        timer.Start();
    }

    void observe_root(xaml::FrameworkElement const& next) {
        if (next == root) return;
        if (root && layout_token) {
            try { root.LayoutUpdated(layout_token); }
            catch (winrt::hresult_error const& error) { if (error.code() != RO_E_CLOSED) throw; }
        }
        layout_token = {};
        root = next;
        if (root) {
            std::weak_ptr<View> weak = shared_from_this();
            layout_token = root.LayoutUpdated([weak](auto const&, auto const&) {
                if (auto self = weak.lock()) self->dirty = true;
            });
        }
        dirty = true;
    }

    bool bind(XamlSource const& source, bool cached) {
        if (!owner->active() || !source_matches(source, owner->taskbar)) return false;
        auto content = source.Content();
        if (!contains_taskbar(content)) return false;
        auto frame = content.try_as<xaml::FrameworkElement>();
        if (!frame) return false;
        if (cached && InterlockedCompareExchange(&owner->state->progress, spirit_tray::cached, 0) != 0) return false;
        DWORD thread = 0;
        if (!owner->writer_thread.compare_exchange_strong(thread, GetCurrentThreadId()) && thread != GetCurrentThreadId()) return false;
        selected = source;
        observe_root(frame);
        owner->mark(spirit_tray::target);
        return true;
    }

    bool add(xaml::DependencyObject const& target, xaml::DependencyProperty const& dp, Inspectable const& value,
        PropertyRole role = PropertyRole::Style) {
        const auto seen = role == PropertyRole::TrayLayout ? layout_generation : generation;
        for (auto const& property : properties) {
            if (property->element == target && property->property == dp) {
                property->seen = seen;
                if (!same_value(dp, property->applied, value)) {
                    property->applied = value;
                    return property->write();
                }
                return false;
            }
        }
        if (!claimed) {
            // Record pending restoration before touching XAML, then recheck the lease.
            InterlockedExchange(reinterpret_cast<volatile LONG*>(&owner->state->fill_count), 1);
            claimed = true;
            if (!owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
        }
        auto property = std::make_shared<Property>(target, dp, value, role, owner);
        property->seen = seen;
        property->observe();
        properties.push_back(property);
        return property->write();
    }

    void restore_unused(bool layout, bool keep_current) {
        const auto seen = layout ? layout_generation : generation;
        for (auto it = properties.begin(); it != properties.end();) {
            auto const& property = *it;
            if ((property->role == PropertyRole::TrayLayout) != layout || (keep_current && property->seen == seen)) {
                ++it;
                continue;
            }
            try { property->restore(); }
            catch (winrt::hresult_error const& error) { if (error.code() != RO_E_CLOSED) throw; }
            it = properties.erase(it);
        }
    }

    void restore(bool publish) {
        bool had_properties = claimed || !properties.empty();
        HRESULT error = S_OK;
        std::vector<std::shared_ptr<Property>> remaining;
        for (auto it = properties.rbegin(); it != properties.rend(); ++it) {
            try { (*it)->restore(); }
            catch (...) {
                HRESULT failure = winrt::to_hresult();
                if (failure == RO_E_CLOSED) continue;
                remaining.push_back(*it);
                if (SUCCEEDED(error)) error = failure;
            }
        }
        std::reverse(remaining.begin(), remaining.end());
        properties = std::move(remaining);
        tray_rows.clear();
        if (FAILED(error)) {
            if (owner) owner->publish(-1, error, 1);
            winrt::throw_hresult(error);
        }
        dark = -1;
        claimed = false;
        missing_since = 0;
        if (owner && had_properties) {
            if (publish) owner->publish(2);
            else if (owner->owns_state()) InterlockedExchange(reinterpret_cast<volatile LONG*>(&owner->state->fill_count), 0);
        }
    }

    void remember_root() {
        if (cached_verified) return;
        std::lock_guard lock(session_mutex);
        if (current_session.lock() != owner || !owner->active()) return;
        try { cached_root = {owner->taskbar, winrt::make_weak(selected), winrt::make_weak(root.Dispatcher())}; }
        catch (winrt::hresult_error const& error) {
            if (error.code() != E_NOINTERFACE) throw;
            cached_root = {};
        }
        cached_verified = true;
    }

    void lose_root(HRESULT cause = S_OK) {
        std::lock_guard lock(session_mutex);
        if (current_session.lock() == owner && cached_root.taskbar == owner->taskbar) cached_root = {};
        owner->publish(spirit_tray::root_lost, cause);
    }

    void wait_for_target() {
        dirty = true;
        auto now = GetTickCount64();
        if (!missing_since) missing_since = now;
        if (now - missing_since >= 2000) {
            lose_root();
            stop();
        }
    }

    void contrast_plate(xaml::DependencyObject const& element, media::Brush const& background) {
        auto image = element.try_as<xaml::Controls::Image>();
        if (!image) return;
        auto grid = media::VisualTreeHelper::GetParent(image).try_as<xaml::Controls::Grid>();
        if (!grid || grid.Name() != L"ContainerGrid") return;
        auto content = media::VisualTreeHelper::GetParent(grid);
        if (!content || winrt::get_class_name(content) != L"SystemTray.ImageIconContent") return;
        bool notification = false;
        bool tray = false;
        auto ancestor = media::VisualTreeHelper::GetParent(content);
        for (int depth = 0; ancestor && depth < 64; ++depth) {
            auto type = winrt::get_class_name(ancestor);
            if (type == L"SystemTray.NotifyIconView") notification = true;
            if (type == L"SystemTray.SystemTrayFrame") { tray = true; break; }
            ancestor = media::VisualTreeHelper::GetParent(ancestor);
        }
        if (!notification || !tray) return;
        // App bitmaps do not follow RequestedTheme; retain their pixels and give them a bounded neutral surface.
        add(grid, xaml::Controls::Panel::BackgroundProperty(), background);
        add(grid, xaml::Controls::Grid::CornerRadiusProperty(), winrt::box_value(xaml::CornerRadius{6, 6, 6, 6}));
        add(grid, xaml::FrameworkElement::WidthProperty(), winrt::box_value(24.0));
        add(grid, xaml::FrameworkElement::HeightProperty(), winrt::box_value(24.0));
        add(grid, xaml::FrameworkElement::HorizontalAlignmentProperty(), winrt::box_value(xaml::HorizontalAlignment::Center));
        add(grid, xaml::FrameworkElement::VerticalAlignmentProperty(), winrt::box_value(xaml::VerticalAlignment::Center));
    }

    void find_clock_row(xaml::FrameworkElement const& tray, xaml::FrameworkElement const& date_time) {
        if (!tray || !date_time) return;
        auto branch = xaml::DependencyObject{date_time};
        for (int depth = 0; branch && depth < 64; ++depth) {
            auto parent = media::VisualTreeHelper::GetParent(branch);
            if (parent == tray) break;
            branch = parent;
        }
        if (!branch || media::VisualTreeHelper::GetParent(branch) != tray) return;
        auto clock = branch.try_as<xaml::FrameworkElement>();
        if (!clock) return;
        auto name = clock.Name();
        if (clock != date_time && name != L"NotificationCenterButton" && name != L"ClockButton" &&
            name != L"SecondaryClockStack" && winrt::get_class_name(clock) != L"SystemTray.ClockButton") return;
        for (int index = 0; index < media::VisualTreeHelper::GetChildrenCount(date_time); ++index) {
            auto container = media::VisualTreeHelper::GetChild(date_time, index).try_as<xaml::Controls::Grid>();
            if (!container || container.Name() != L"ContainerGrid") continue;
            for (int inner = 0; inner < media::VisualTreeHelper::GetChildrenCount(container); ++inner) {
                auto text = media::VisualTreeHelper::GetChild(container, inner).try_as<xaml::Controls::StackPanel>();
                if (!text) continue;
                xaml::Controls::TextBlock time{nullptr}, date{nullptr};
                bool recognized = true;
                for (int i = 0; i < media::VisualTreeHelper::GetChildrenCount(text); ++i) {
                    auto label = media::VisualTreeHelper::GetChild(text, i).try_as<xaml::Controls::TextBlock>();
                    if (label && label.Name() == L"TimeInnerTextBlock" && !time) time = label;
                    else if (label && label.Name() == L"DateInnerTextBlock" && !date) date = label;
                    else { recognized = false; break; }
                }
                if (!recognized || !time) continue;
                tray_rows.push_back({tray, clock, date_time, text, time, date});
                return;
            }
        }
    }

    void position_row(std::vector<TrayItem> const& items, double right, double width) {
        constexpr double max_gap = 4;
        const double gaps = static_cast<double>(items.size() - 1);
        const double gap = gaps ? std::min(max_gap, std::max(0.0, right - width) / gaps) : 0;
        double left = right - width - gap * gaps;
        for (auto const& item : items) {
            auto transform = media::TranslateTransform();
            transform.X(std::round((left - item.left) * 64) / 64);
            add(item.element, xaml::UIElement::RenderTransformProperty(), transform, PropertyRole::TrayLayout);
            left += item.width + gap;
        }
    }

    bool layout_tray_rows() {
        const TrayRows* visible_clock = nullptr;
        for (auto const& rows : tray_rows) {
            if (rows.button.Visibility() != xaml::Visibility::Visible ||
                rows.content.Visibility() != xaml::Visibility::Visible ||
                rows.text.Visibility() != xaml::Visibility::Visible ||
                rows.time.Visibility() != xaml::Visibility::Visible ||
                rows.time.ActualWidth() <= 0 || rows.time.ActualHeight() <= 0) continue;
            if (visible_clock) return false;
            visible_clock = &rows;
        }
        if (!visible_clock) return false;
        auto const& tray_row = visible_clock->tray;
        auto const& clock_button = visible_clock->button;
        auto const& date = visible_clock->date;
        auto stack = tray_row.try_as<xaml::Controls::StackPanel>();
        if (tray_row.FlowDirection() != xaml::FlowDirection::LeftToRight ||
            (stack ? stack.Orientation() != xaml::Controls::Orientation::Horizontal
                   : !tray_row.try_as<xaml::Controls::Grid>())) return false;

        RECT rectangle{};
        auto dpi = GetDpiForWindow(owner->taskbar);
        if (!dpi || !GetClientRect(owner->taskbar, &rectangle)) return false;
        const double height = (rectangle.bottom - rectangle.top) * 96.0 / dpi;
        constexpr double min_icon_height = 24;
        const double status_height = std::min(24.0, height - min_icon_height);
        if (status_height < 22 || tray_row.ActualHeight() <= 0) return false;

        std::vector<TrayItem> upper, lower;
        xaml::FrameworkElement show_desktop{nullptr};
        const auto count = media::VisualTreeHelper::GetChildrenCount(tray_row);
        for (int index = 0; index < count; ++index) {
            auto item = media::VisualTreeHelper::GetChild(tray_row, index).try_as<xaml::FrameworkElement>();
            if (!item || item.Visibility() != xaml::Visibility::Visible ||
                item.ActualWidth() <= 0 || item.ActualHeight() <= 0) continue;
            const auto kind = item == clock_button ? TrayItemKind::Clock : tray_item_kind(item);
            if (kind == TrayItemKind::ShowDesktop) {
                if (show_desktop) return false;
                show_desktop = item;
                continue;
            }
            (kind == TrayItemKind::Icons ? upper : lower).push_back({item, kind});
        }
        if (std::none_of(lower.begin(), lower.end(), [](auto const& item) { return item.kind == TrayItemKind::Clock; })) {
            return false;
        }

        auto measure = add(tray_row, xaml::FrameworkElement::HeightProperty(), winrt::box_value(height), PropertyRole::TrayLayout);
        if (date) {
            measure |= add(date, xaml::UIElement::VisibilityProperty(),
                winrt::box_value(xaml::Visibility::Collapsed), PropertyRole::TrayLayout);
        }
        const auto size_item = [&](xaml::FrameworkElement const& item, double row_height, xaml::VerticalAlignment alignment) {
            measure |= add(item, xaml::FrameworkElement::MinHeightProperty(), winrt::box_value(0.0), PropertyRole::TrayLayout);
            measure |= add(item, xaml::FrameworkElement::HeightProperty(), winrt::box_value(row_height), PropertyRole::TrayLayout);
            measure |= add(item, xaml::FrameworkElement::VerticalAlignmentProperty(), winrt::box_value(alignment), PropertyRole::TrayLayout);
        };
        for (auto const& item : upper) size_item(item.element, height - status_height, xaml::VerticalAlignment::Top);
        for (auto const& item : lower) size_item(item.element, status_height, xaml::VerticalAlignment::Bottom);
        if (show_desktop) size_item(show_desktop, height - status_height, xaml::VerticalAlignment::Top);
        // The clock's width must come from the layout pass after collapsing the date.
        if (measure) tray_row.UpdateLayout();

        const auto left_of = [&](xaml::FrameworkElement const& element) {
            const auto translation = element.RenderTransform().try_as<media::TranslateTransform>();
            return element.TransformToVisual(tray_row).TransformPoint({0, 0}).X -
                (translation ? translation.X() : 0);
        };
        double right = tray_row.ActualWidth();
        // Keep the native Show Desktop strip at the edge, outside both rows.
        if (show_desktop) right = std::min(right, left_of(show_desktop));
        if (!std::isfinite(right) || right <= 0) return false;
        const auto measure_row = [&](std::vector<TrayItem>& items) {
            double width = 0;
            for (auto& item : items) {
                item.left = left_of(item.element);
                item.width = item.element.ActualWidth();
                if (!std::isfinite(item.left) || !std::isfinite(item.width) || item.width <= 0) return -1.0;
                width += item.width;
            }
            std::stable_sort(items.begin(), items.end(), [](TrayItem const& first, TrayItem const& second) {
                return first.kind == second.kind ? first.left < second.left : first.kind < second.kind;
            });
            return width;
        };
        const double upper_width = measure_row(upper);
        const double lower_width = measure_row(lower);
        if (upper_width < 0 || lower_width <= 0 || std::max(upper_width, lower_width) > right) return false;
        if (!upper.empty()) position_row(upper, right, upper_width);
        position_row(lower, right, lower_width);
        return true;
    }

    void update_tray_layout() {
        ++layout_generation;
        restore_unused(true, layout_tray_rows());
    }

    void apply() {
        ++generation;
        std::vector<xaml::DependencyObject> pending;
        bool found_frame = false;
        xaml::FrameworkElement tray{nullptr};
        std::vector<xaml::FrameworkElement> date_times;
        xaml::FrameworkElement frame{nullptr};
        pending.push_back(root);
        std::size_t visited = 0;
        if (!transparent) transparent = media::SolidColorBrush(winrt::Windows::UI::Color{0, 0, 0, 0});
        if (!bitmap_background) bitmap_background = media::SolidColorBrush(winrt::Windows::UI::Color{224, 242, 242, 242});
        while (!pending.empty()) {
            if (++visited > 8192) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_BUFFER_OVERFLOW));
            auto element = pending.back();
            pending.pop_back();
            auto control = element.try_as<xaml::FrameworkElement>();
            auto type = winrt::get_class_name(element);
            contrast_plate(element, bitmap_background);
            if (type == L"Taskbar.TaskbarFrame") {
                frame = control;
                found_frame = true;
            }
            if (control && control.Name() == L"SystemTrayFrameGrid") tray = control;
            if (control && type == L"SystemTray.DateTimeIconContent") date_times.push_back(control);
            if (found_frame && control && type == L"Windows.UI.Xaml.Shapes.Rectangle" &&
                (control.Name() == L"BackgroundFill" || control.Name() == L"BackgroundStroke")) {
                // Require a TaskbarFrame ancestor, excluding thumbnails and popups.
                auto ancestor = media::VisualTreeHelper::GetParent(element);
                bool belongs = false;
                for (int depth = 0; ancestor && depth < 64; ++depth) {
                    if (ancestor == frame) { belongs = true; break; }
                    ancestor = media::VisualTreeHelper::GetParent(ancestor);
                }
                if (belongs) add(element, xaml::Shapes::Shape::FillProperty(), transparent,
                    control.Name() == L"BackgroundFill" ? PropertyRole::BackgroundFill : PropertyRole::Style);
            }
            auto count = media::VisualTreeHelper::GetChildrenCount(element);
            for (int index = 0; index < count; ++index) pending.push_back(media::VisualTreeHelper::GetChild(element, index));
        }
        if (!found_frame) {
            wait_for_target();
            return;
        }
        auto theme_target = tray ? tray : frame;
        auto wanted = InterlockedCompareExchange(&owner->state->dark, 0, 0);
        if (wanted != 0 && wanted != 1) winrt::throw_hresult(E_INVALIDARG);
        auto theme = wanted ? xaml::ElementTheme::Dark : xaml::ElementTheme::Light;
        add(theme_target, xaml::FrameworkElement::RequestedThemeProperty(), winrt::box_value(theme));
        restore_unused(false, true);
        tray_rows.clear();
        for (auto const& date_time : date_times) find_clock_row(tray, date_time);
        update_tray_layout();
        dark = wanted;
        auto fills = std::count_if(properties.begin(), properties.end(), [](auto const& property) {
            return property->role == PropertyRole::BackgroundFill;
        });
        if (!fills) {
            // A newly attached frame can still be building its background template.
            if (cached_verified || (owner->progress() & spirit_tray::cached)) wait_for_target();
            else { missing_since = 0; dirty = true; }
            return;
        }
        missing_since = 0;
        if (!owner->active()) return;
        remember_root();
        owner->publish(1, S_OK, static_cast<std::uint32_t>(fills));
        dirty = false;
    }

    void stop() {
        observe_root(nullptr);
        restore(!owner->active());
        if (timer) {
            timer.Stop();
            timer.Tick(tick_token);
            timer = nullptr;
        }
        sources.clear();
        selected = nullptr;
        transparent = nullptr;
        bitmap_background = nullptr;
        if (thread_view.get() == this) thread_view.reset();
    }

    void tick() noexcept {
        try {
            auto status = InterlockedCompareExchange(&owner->state->status, 0, 0);
            if (!owner->active() || status < 0 || status == spirit_tray::root_lost) {
                stop();
                return;
            }
            if (!selected && (owner->progress() & spirit_tray::target) && owner->writer_thread != GetCurrentThreadId()) {
                stop();
                return;
            }
            if (!selected) {
                // XAML calls may synchronously deliver other mutations on this UI thread.
                auto candidates = sources;
                for (auto const& [handle, source] : candidates) {
                    try {
                        if (bind(source, false)) break;
                    } catch (winrt::hresult_error const& error) {
                        if (error.code() != RO_E_CLOSED && error.code() != RPC_E_WRONG_THREAD) throw;
                        auto it = sources.find(handle);
                        if (it != sources.end() && it->second == source) sources.erase(it);
                    }
                }
                if (!selected) return;
                sources.clear();
            }
            if (!source_matches(selected, owner->taskbar)) { wait_for_target(); return; }
            auto content = selected.Content().try_as<xaml::FrameworkElement>();
            observe_root(content);
            if (!root || (dirty && !contains_taskbar(content))) { wait_for_target(); return; }
            if (!(owner->progress() & spirit_tray::apply_style)) {
                dirty = false;
                missing_since = 0;
                return;
            }
            if (dark != InterlockedCompareExchange(&owner->state->dark, 0, 0)) dirty = true;
            if (dirty) apply();
            else update_tray_layout();
        } catch (...) {
            auto error = winrt::to_hresult();
            if (owner->active()) {
                if (error == RO_E_CLOSED) lose_root(error);
                else owner->publish(-1, error);
            }
            try { stop(); }
            catch (...) { owner->publish(-1, winrt::to_hresult(), claimed ? 1 : 0); }
        }
    }
};

std::shared_ptr<View> view_for(std::shared_ptr<Session> const& owner) {
    if (!owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
    if (thread_view && thread_view->owner == owner) return thread_view;
    if (auto previous = thread_view) {
        if (previous->owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_BUSY));
        previous->stop();
    }
    auto view = std::make_shared<View>(owner);
    view->start();
    thread_view = view;
    return view;
}

void select_session(std::shared_ptr<Session> const& owner) {
    CachedRoot cache;
    {
        std::lock_guard lock(session_mutex);
        if (!owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
        auto previous = current_session.lock();
        if (previous && previous->name == owner->name) return;
        if (previous && (previous->active() || (previous->progress() & spirit_tray::subscription_held) ||
            InterlockedCompareExchange(reinterpret_cast<LONG*>(&previous->state->fill_count), 0, 0))) {
            winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_BUSY));
        }
        current_session = owner;
        cache = cached_root;
    }
    install_placement_guard(owner);
    try {
        if (cache.taskbar == owner->taskbar) {
            if (auto dispatcher = cache.dispatcher.get()) {
                dispatcher.RunAsync(winrt::Windows::UI::Core::CoreDispatcherPriority::Normal, [owner, cache] {
                    if (!owner->active() || owner->progress() != 0) return;
                    try {
                        if (auto source = cache.source.get(); source && view_for(owner)->bind(source, true)) return;
                    } catch (...) {
                        if (owner->progress() & spirit_tray::cached) {
                            owner->publish(-1, winrt::to_hresult());
                            return;
                        }
                    }
                    InterlockedCompareExchange(&owner->state->progress, spirit_tray::discover, 0);
                });
                return;
            }
        }
    } catch (winrt::hresult_error const& error) {
        if (error.code() != RO_E_CLOSED && error.code() != RPC_E_DISCONNECTED) throw;
    }
    InterlockedCompareExchange(&owner->state->progress, spirit_tray::discover, 0);
}

struct Watcher : winrt::implements<Watcher, IVisualTreeServiceCallback2, winrt::non_agile> {
    std::shared_ptr<Session> owner;
    winrt::agile_ref<IXamlDiagnostics> diagnostics;
    std::shared_ptr<std::atomic<bool>> detached = std::make_shared<std::atomic<bool>>(false);
    std::atomic<bool> collecting{true};

    Watcher(std::shared_ptr<Session> lease, winrt::com_ptr<IXamlDiagnostics> site)
        : owner(std::move(lease)), diagnostics(site) {}

    void run() noexcept {
        auto apartment = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        winrt::com_ptr<IVisualTreeService3> service;
        HRESULT advised = E_PENDING;
        try {
            winrt::check_hresult(apartment);
            if (owner->active() && !detached->load()) {
                auto site = diagnostics.get();
                if (!site) winrt::throw_hresult(RPC_E_DISCONNECTED);
                service = site.as<IVisualTreeService3>();
                advised = service->AdviseVisualTreeChange(this);
                // A partial replay may report E_UNEXPECTED after delivering the target tree.
                if (advised != E_UNEXPECTED) winrt::check_hresult(advised);
                else InterlockedCompareExchange(&owner->state->error, advised, S_OK);
                const auto replay_deadline = GetTickCount64() + 1200;
                while (owner->active() && !detached->load()) {
                    if ((owner->progress() & spirit_tray::target) ||
                        InterlockedCompareExchange(&owner->state->status, 0, 0) != 0) break;
                    if (advised == E_UNEXPECTED && !(owner->progress() & spirit_tray::incomplete_replay) &&
                        GetTickCount64() >= replay_deadline) {
                        // The host can rebind once. Its last attempt keeps collecting for the remaining budget.
                        owner->mark(spirit_tray::incomplete_replay);
                    }
                    Sleep(25);
                }
            }
        } catch (...) { if (owner->active()) owner->publish(-1, winrt::to_hresult()); }

        // No successor can subscribe until Windows acknowledges this specific callback's release.
        collecting = false;
        DWORD retry_ms = 50;
        while (service && !detached->load()) {
            auto hr = service->UnadviseVisualTreeChange(this);
            // Unadvise checks callback identity. A mismatched callback no longer owns this subscription.
            if (SUCCEEDED(hr) || hr == E_UNEXPECTED || hr == CONNECT_E_NOCONNECTION ||
                hr == RO_E_CLOSED || hr == RPC_E_DISCONNECTED) break;
            // Recovery can outlive the host. Keep the callback and its service together until released.
            InterlockedExchange(&owner->state->error, hr);
            Sleep(retry_ms);
            retry_ms = std::min<DWORD>(retry_ms * 2, 1000);
        }
        service = nullptr;
        InterlockedAnd(&owner->state->progress, ~spirit_tray::subscription_held);
        if (detached->load() && owner->active() &&
            !(owner->progress() & spirit_tray::target) && InterlockedCompareExchange(&owner->state->status, 0, 0) == 0) {
            owner->publish(spirit_tray::root_lost, RPC_E_DISCONNECTED);
        }
        if (SUCCEEDED(apartment)) CoUninitialize();
    }

    HRESULT STDMETHODCALLTYPE OnVisualTreeChange(ParentChildRelation relation, VisualElement element, VisualMutationType mutation) noexcept override {
        try {
            auto flags = owner->progress();
            if (collecting && !detached->load() && !(flags & spirit_tray::target) &&
                InterlockedCompareExchange(&owner->state->active, 0, 0) == 1) {
                if (!(flags & spirit_tray::replay)) owner->mark(spirit_tray::replay);
                const bool typed_source = mutation == Add && element.Type &&
                    std::wstring_view(element.Type, SysStringLen(element.Type)) == L"Windows.UI.Xaml.Hosting.DesktopWindowXamlSource";
                if (mutation == Add && (typed_source || !relation.Parent)) {
                    auto site = diagnostics.get();
                    if (!site) winrt::throw_hresult(RPC_E_DISCONNECTED);
                    Inspectable object{nullptr};
                    auto result = site->GetIInspectableFromHandle(element.Handle,
                        reinterpret_cast<::IInspectable**>(winrt::put_abi(object)));
                    if (typed_source) winrt::check_hresult(result);
                    if (SUCCEEDED(result) && object) {
                        if (auto source = object.try_as<XamlSource>()) view_for(owner)->sources.insert_or_assign(element.Handle, source);
                    }
                } else if (mutation == Remove && thread_view && thread_view->owner == owner) {
                    thread_view->sources.erase(element.Handle);
                }
            }
        } catch (...) {
            auto error = winrt::to_hresult();
            if (owner->active() && error != RO_E_CLOSED && error != RPC_E_WRONG_THREAD) owner->publish(-1, error);
        }
        if (mutation == Add) {
            SysFreeString(element.SrcInfo.FileName);
            SysFreeString(element.SrcInfo.Hash);
            SysFreeString(element.Name);
            SysFreeString(element.Type);
        }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnElementStateChanged(InstanceHandle, VisualElementState, LPCWSTR) noexcept override { return S_OK; }
};

struct Site : winrt::implements<Site, IObjectWithSite, winrt::non_agile> {
    std::mutex mutex;
    std::uint64_t detach_count = 0;
    winrt::com_ptr<IUnknown> site;
    std::shared_ptr<std::atomic<bool>> detached;

    HRESULT STDMETHODCALLTYPE SetSite(IUnknown* value) noexcept override {
        std::shared_ptr<Session> owner;
        try {
            std::uint64_t observed;
            winrt::com_ptr<IUnknown> previous;
            {
                std::lock_guard lock(mutex);
                if (!value) {
                    ++detach_count;
                    if (detached) detached->store(true);
                    detached.reset();
                    previous = std::move(site);
                }
                observed = detach_count;
            }
            if (!value) return S_OK;
            winrt::com_ptr<IXamlDiagnostics> diagnostics;
            winrt::check_hresult(value->QueryInterface(IID_PPV_ARGS(diagnostics.put())));
            BSTR data = nullptr;
            winrt::check_hresult(diagnostics->GetInitializationData(&data));
            std::unique_ptr<OLECHAR, decltype(&SysFreeString)> mapping(data, SysFreeString);
            owner = registered_session(std::wstring(data ? data : L"", SysStringLen(data)));
            const LONG initial = spirit_tray::discover;
            if (InterlockedCompareExchange(&owner->state->progress,
                initial | spirit_tray::registered | spirit_tray::subscription_held, initial) != initial) return S_FALSE;
            try {
                if (!owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
                auto watcher = winrt::make_self<Watcher>(owner, diagnostics);
                {
                    std::lock_guard lock(mutex);
                    if (detach_count != observed || !owner->active()) winrt::throw_hresult(HRESULT_FROM_WIN32(ERROR_CANCELLED));
                    previous = std::move(site);
                    site.copy_from(value);
                    detached = watcher->detached;
                }
                std::thread([watcher] { watcher->run(); }).detach();
            } catch (...) {
                InterlockedAnd(&owner->state->progress, ~spirit_tray::subscription_held);
                throw;
            }
            return S_OK;
        } catch (...) {
            auto error = winrt::to_hresult();
            if (owner && owner->active()) owner->publish(-1, error);
            return error;
        }
    }

    HRESULT STDMETHODCALLTYPE GetSite(REFIID iid, void** result) noexcept override {
        if (!result) return E_POINTER;
        *result = nullptr;
        winrt::com_ptr<IUnknown> current;
        { std::lock_guard lock(mutex); current = site; }
        return current ? current->QueryInterface(iid, result) : E_FAIL;
    }
};

struct Factory : winrt::implements<Factory, IClassFactory> {
    HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* outer, REFIID iid, void** result) noexcept override {
        if (!result) return E_POINTER;
        *result = nullptr;
        if (outer) return CLASS_E_NOAGGREGATION;
        try { return winrt::make<Site>().as(iid, result); }
        catch (...) { return winrt::to_hresult(); }
    }
    HRESULT STDMETHODCALLTYPE LockServer(BOOL) noexcept override { return S_OK; }
};

std::wstring module_path() {
    std::wstring path(32768, L'\0');
    auto length = GetModuleFileNameW(module_handle, path.data(), static_cast<DWORD>(path.size()));
    winrt::check_bool(length && length < path.size());
    path.resize(length);
    return path;
}

using Initialize = decltype(&InitializeXamlDiagnosticsEx);

struct AttemptResult {
    Handle completed{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    HRESULT result = E_PENDING;
};

struct Attempt {
    std::shared_ptr<AttemptResult> response;
    HMODULE self = nullptr;
    HMODULE xaml_library = nullptr;
    Initialize function = nullptr;
    DWORD pid = 0;
    std::wstring endpoint;
    std::wstring path;
    std::wstring mapping;
    ~Attempt() { if (xaml_library) FreeLibrary(xaml_library); }
};

DWORD WINAPI initialize_attempt(void* parameter) noexcept {
    std::unique_ptr<Attempt> attempt(static_cast<Attempt*>(parameter));
    auto self = attempt->self;
    auto apartment = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    attempt->response->result = apartment;
    if (SUCCEEDED(apartment)) {
        attempt->response->result = attempt->function(attempt->endpoint.c_str(), attempt->pid,
            nullptr, attempt->path.c_str(), tap_class, attempt->mapping.c_str());
        CoUninitialize();
    }
    SetEvent(attempt->response->completed.value);
    attempt.reset();
    FreeLibraryAndExitThread(self, 0);
}

HRESULT initialize(std::shared_ptr<Session> const& target) noexcept {
    try {
        auto path = module_path();
        HRESULT result = HRESULT_FROM_WIN32(ERROR_NOT_FOUND);
        for (int index = 1; index <= 64 && target->active(); ++index) {
            // Initialization is cached per calling thread, so each endpoint needs a fresh one.
            auto attempt = std::make_unique<Attempt>();
            attempt->response = std::make_shared<AttemptResult>();
            winrt::check_bool(attempt->response->completed.value != nullptr);
            attempt->xaml_library = LoadLibraryExW(L"Windows.UI.Xaml.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
            winrt::check_bool(attempt->xaml_library != nullptr);
            attempt->function = reinterpret_cast<Initialize>(GetProcAddress(attempt->xaml_library, "InitializeXamlDiagnosticsEx"));
            winrt::check_bool(attempt->function != nullptr);
            attempt->pid = target->explorer_pid;
            attempt->endpoint = L"VisualDiagConnection" + std::to_wstring(index);
            attempt->path = path;
            attempt->mapping = target->name;
            winrt::check_bool(GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
                reinterpret_cast<LPCWSTR>(initialize_attempt), &attempt->self));
            auto response = attempt->response;
            Handle worker(CreateThread(nullptr, 0, initialize_attempt, attempt.get(), 0, nullptr));
            if (!worker.value) { auto error = last_error(); FreeLibrary(attempt->self); return error; }
            attempt.release();
            while (true) {
                auto wait = WaitForSingleObject(response->completed.value, 50);
                if (wait == WAIT_OBJECT_0) break;
                if (wait != WAIT_TIMEOUT) return last_error();
                if (!target->active()) return HRESULT_FROM_WIN32(ERROR_CANCELLED);
            }
            result = response->result;
            if (SUCCEEDED(result) || result != HRESULT_FROM_WIN32(ERROR_NOT_FOUND)) break;
        }
        return result;
    } catch (...) { return winrt::to_hresult(); }
}

}

STDAPI DllGetClassObject(REFCLSID clsid, REFIID iid, void** result) {
    if (!result) return E_POINTER;
    *result = nullptr;
    if (clsid != tap_class) return CLASS_E_CLASSNOTAVAILABLE;
    try { return winrt::make<Factory>().as(iid, result); }
    catch (...) { return winrt::to_hresult(); }
}

STDAPI DllCanUnloadNow() { return S_FALSE; }

#pragma comment(linker, "/export:DllGetClassObject,PRIVATE")
#pragma comment(linker, "/export:DllCanUnloadNow,PRIVATE")

extern "C" __declspec(dllexport) LRESULT CALLBACK SpiritAgentHook(int code, WPARAM wparam, LPARAM lparam) noexcept {
    if (code >= 0 && lparam) {
        auto message = reinterpret_cast<CWPSTRUCT const*>(lparam);
        if (message->message == RegisterWindowMessageW(attach_message) && message->wParam <= 0xffff) {
            wchar_t name[256]{};
            if (GlobalGetAtomNameW(static_cast<ATOM>(message->wParam), name, ARRAYSIZE(name))) {
                std::shared_ptr<Session> owner;
                try {
                    owner = std::make_shared<Session>(name, GetCurrentProcessId());
                    if (message->hwnd != owner->taskbar) winrt::throw_hresult(E_ACCESSDENIED);
                    select_session(owner);
                } catch (...) {
                    if (owner) owner->publish(-1, winrt::to_hresult());
                }
            }
        }
    }
    return CallNextHookEx(nullptr, code, wparam, lparam);
}

extern "C" __declspec(dllexport) HRESULT WINAPI SpiritAgentAttach(DWORD explorer_pid, LPCWSTR mapping_name) noexcept {
    try {
        if (!mapping_name) return E_POINTER;
        auto target = std::make_shared<Session>(mapping_name, explorer_pid);
        // The taskbar thread verifies cached XAML objects on their owning dispatcher.
        DWORD actual_pid = 0;
        auto thread = GetWindowThreadProcessId(target->taskbar, &actual_pid);
        if (!thread || actual_pid != explorer_pid) return E_ACCESSDENIED;
        auto hook = SetWindowsHookExW(WH_CALLWNDPROC, SpiritAgentHook, module_handle, thread);
        if (!hook) return last_error();
        auto atom = GlobalAddAtomW(mapping_name);
        if (!atom) { auto error = last_error(); UnhookWindowsHookEx(hook); return error; }
        DWORD_PTR ignored = 0;
        auto delivered = SendMessageTimeoutW(target->taskbar, RegisterWindowMessageW(attach_message), atom, 0,
            SMTO_ABORTIFHUNG | SMTO_BLOCK, 250, &ignored);
        auto result = delivered ? S_OK : last_error();
        GlobalDeleteAtom(atom);
        UnhookWindowsHookEx(hook);
        winrt::check_hresult(result);
        PlacementGuard placement(target);
        auto placed = InterlockedCompareExchange(&placement.state->status, 0, 0);
        if (placed < 0) return placement.state->error;
        if (placed != 1) return HRESULT_FROM_WIN32(ERROR_NOT_READY);
        auto cache_deadline = GetTickCount64() + 500;
        while (target->active()) {
            auto status = InterlockedCompareExchange(&target->state->status, 0, 0);
            if (status < 0) return target->state->error;
            if (status == 1) return S_OK;
            auto flags = target->progress();
            if (!flags && GetTickCount64() >= cache_deadline) {
                InterlockedCompareExchange(&target->state->progress, spirit_tray::discover, 0);
                flags = target->progress();
            }
            if (flags == spirit_tray::discover) {
                auto registration = initialize(target);
                if (FAILED(registration) && !(target->progress() & spirit_tray::registered)) return registration;
                break;
            }
            Sleep(20);
        }
        while (target->active()) {
            auto status = InterlockedCompareExchange(&target->state->status, 0, 0);
            if (status < 0) return target->state->error;
            if (status == 1 && !(target->progress() & spirit_tray::subscription_held)) return S_OK;
            Sleep(25);
        }
        return HRESULT_FROM_WIN32(ERROR_CANCELLED);
    } catch (...) { return winrt::to_hresult(); }
}

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID) noexcept {
    if (reason == DLL_PROCESS_ATTACH) module_handle = instance;
    return TRUE;
}
