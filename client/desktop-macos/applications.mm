#include "host.hpp"

#include <filesystem>
#include <strings.h>
#include <unordered_set>

namespace desktop_macos {

namespace fs = std::filesystem;

struct AppInfo { std::string path, name; };

struct ApplicationSource {
  std::vector<AppInfo> applications;
  std::string error;

  void Failed(const std::string &reason) {
    if (error.empty()) error = reason;
  }
};

static bool IsApplication(const fs::path &path) {
  return strcasecmp(path.extension().c_str(), ".app") == 0;
}

static AppInfo ReadApplication(const std::string &path) {
  NSString *filename = String(path);
  if (!filename || !IsApplication(path)) throw std::runtime_error("应用目录无效。");
  NSURL *url = [NSURL fileURLWithPath:filename isDirectory:YES];
  NSBundle *bundle = [NSBundle bundleWithURL:url];
  NSURL *executable = bundle.executableURL;
  NSNumber *regular = nil;
  if (!bundle || !bundle.infoDictionary || !executable ||
      ![executable getResourceValue:&regular forKey:NSURLIsRegularFileKey error:nil] || !regular.boolValue ||
      ![NSFileManager.defaultManager isExecutableFileAtPath:executable.path])
    throw std::runtime_error("应用缺少有效的程序文件：" + path);
  NSString *name = [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"] ?: [bundle objectForInfoDictionaryKey:@"CFBundleName"];
  if (![name isKindOfClass:NSString.class] || !name.length) name = url.path.lastPathComponent.stringByDeletingPathExtension;
  return {path, Utf8(name)};
}

static napi_value ApplicationFields(napi_env env, const AppInfo &application) {
  napi_value value = Object(env);
  Set(env, value, "path", Text(env, application.path));
  Set(env, value, "name", Text(env, application.name));
  return value;
}

static bool WithinScanBudget(Job &job, size_t remaining, ApplicationSource &result) {
  job.Current();
  if (std::chrono::steady_clock::now() >= job.deadline - std::chrono::seconds(1)) {
    result.Failed("应用目录读取超时。");
    return false;
  }
  if (remaining == 0) {
    result.Failed("应用目录超过扫描数量上限。");
    return false;
  }
  return true;
}

static void ScanDirectory(Job &job, const fs::path &directory, int depth, size_t &remaining,
                          std::unordered_set<std::string> &seen, ApplicationSource &result) {
  if (!WithinScanBudget(job, remaining, result)) return;
  const fs::directory_iterator end;
  std::error_code error;
  auto entries = fs::directory_iterator(directory, error);
  if (error && error != std::errc::no_such_file_or_directory) result.Failed(error.message());
  for (; entries != end; entries.increment(error)) {
    if (!WithinScanBudget(job, remaining, result)) break;
    if (entries->path().filename().native().front() == '.') continue;
    try {
      const auto type = entries->symlink_status().type();
      if (IsApplication(entries->path()) && (type == fs::file_type::directory || type == fs::file_type::symlink)) {
        --remaining;
        const auto canonical = fs::canonical(entries->path());
        if (IsApplication(canonical) && !seen.count(canonical.native()) &&
            fs::is_regular_file(canonical / "Contents" / "Info.plist")) {
          seen.insert(canonical.native());
          @autoreleasepool { result.applications.push_back(ReadApplication(canonical.native())); }
        }
      } else if (type == fs::file_type::directory && depth < 2) {
        ScanDirectory(job, entries->path(), depth + 1, remaining, seen, result);
      }
    } catch (const fs::filesystem_error &failure) {
      // 应用可能在扫描过程中被卸载。
      if (failure.code() != std::errc::no_such_file_or_directory) result.Failed(failure.what());
    } catch (const std::runtime_error &failure) {
      job.Current();
      result.Failed(failure.what());
    }
  }
  if (error && error != std::errc::no_such_file_or_directory) result.Failed(error.message());
}

napi_value ScanApplications(napi_env env, napi_callback_info info) {
  return Export(env, [&] {
    size_t count = 1; napi_value argument; Check(napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr));
    if (count != 1) throw std::runtime_error("缺少应用目录。");
    const auto paths = ReadStrings(env, argument, 3);
    auto job = std::make_unique<Job>();
    job->serialAX = false;
    job->spaceBound = false;
    job->deadline = std::chrono::steady_clock::now() + std::chrono::seconds(16);
    auto sources = std::make_shared<std::vector<ApplicationSource>>(paths.size());
    job->execute = [sources, paths](Job &job) {
      size_t remaining = 1000;
      std::unordered_set<std::string> seen;
      for (size_t index = 0; index < paths.size(); ++index) {
        if (!fs::path(paths[index]).is_absolute()) throw std::runtime_error("应用目录必须使用绝对路径。");
        ScanDirectory(job, paths[index], 0, remaining, seen, (*sources)[index]);
      }
    };
    job->complete = [sources](napi_env env, Job &) {
      napi_value result; Check(napi_create_array_with_length(env, sources->size(), &result));
      for (size_t index = 0; index < sources->size(); ++index) {
        const auto &source = (*sources)[index];
        napi_value applications; Check(napi_create_array_with_length(env, source.applications.size(), &applications));
        for (size_t app = 0; app < source.applications.size(); ++app)
          Check(napi_set_element(env, applications, app, ApplicationFields(env, source.applications[app])));
        napi_value value = Object(env);
        Set(env, value, "applications", applications);
        Set(env, value, "error", source.error.empty() ? Null(env) : Text(env, source.error));
        Check(napi_set_element(env, result, index, value));
      }
      return result;
    };
    return Queue(env, std::move(job), "macOS desktop application catalog");
  });
}

napi_value ApplicationInfo(napi_env env, napi_callback_info info) {
  return Export(env, [&] {
    if (!NSThread.isMainThread) throw std::runtime_error("应用信息只能在主线程读取。");
    size_t count = 2; napi_value args[2]; Check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
    if (count < 1) throw std::runtime_error("缺少应用路径。");
    const std::string path = ReadString(env, args[0]);
    bool includeIcon = false;
    if (count > 1) Check(napi_get_value_bool(env, args[1], &includeIcon));
    auto job = std::make_unique<Job>(); job->serialAX = false; job->spaceBound = false;
    auto application = std::make_shared<AppInfo>();
    job->execute = [application, path](Job &) {
      *application = ReadApplication(CanonicalPath([NSURL fileURLWithPath:String(path) isDirectory:YES]));
    };
    job->complete = [application, includeIcon](napi_env env, Job &) {
      napi_value value = ApplicationFields(env, *application);
      std::string icon;
      if (includeIcon) {
        NSImage *source = [NSWorkspace.sharedWorkspace iconForFile:String(application->path)];
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nullptr pixelsWide:64 pixelsHigh:64 bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        if (source && context) {
          [NSGraphicsContext saveGraphicsState]; NSGraphicsContext.currentContext = context;
          [source drawInRect:NSMakeRect(0, 0, 64, 64) fromRect:NSZeroRect operation:NSCompositingOperationCopy fraction:1 respectFlipped:YES hints:nil];
          [NSGraphicsContext restoreGraphicsState];
          NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
          if (png) icon = "data:image/png;base64," + Utf8([png base64EncodedStringWithOptions:0]);
        }
      }
      Set(env, value, "icon", icon.empty() ? Null(env) : Text(env, icon));
      return value;
    };
    return Queue(env, std::move(job), "macOS desktop application metadata");
  });
}

}  // namespace desktop_macos
