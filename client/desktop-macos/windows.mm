#include "host.hpp"

namespace desktop_macos {

napi_value ListWindows(napi_env env, napi_callback_info info) {
  return Export(env, [&] {
    Trusted();
    size_t count = 1; napi_value value; Check(napi_get_cb_info(env, info, &count, &value, nullptr, nullptr));
    if (count != 1) throw std::runtime_error("缺少交互屏范围。");
    auto job = std::make_unique<Job>(); job->bounds = ReadRect(env, value); job->applications = Applications();
    job->frontPid = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    { std::lock_guard<std::mutex> lock(registryMutex); desktopBounds = job->bounds; }
    job->execute = [](Job &job) {
      const auto quartz = QuartzWindows();
      std::vector<std::shared_ptr<Window>> previous;
      { std::lock_guard<std::mutex> lock(registryMutex); for (const auto &item : registry) previous.push_back(item.second); }
      std::unordered_map<std::string, std::shared_ptr<Window>> next;
      const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
      for (const Application &app : job.applications) {
        job.Current();
        AXUIElementRef application = AXUIElementCreateApplication(app.pid);
        CFValue windows, focused;
        try {
          SetAXTimeout(application);
          CopyAttribute(job, application, kAXWindowsAttribute, windows, true);
          if (app.pid == job.frontPid) CopyAttribute(job, application, kAXFocusedWindowAttribute, focused, true);
        }
        catch (...) { CFRelease(application); throw; }
        CFRelease(application);
        if (!windows.value || CFGetTypeID(windows.value) != CFArrayGetTypeID()) continue;
        const CFIndex count = CFArrayGetCount((CFArrayRef)windows.value);
        if (count > 512) throw std::runtime_error("应用返回的窗口数量过多。");
        for (CFIndex index = 0; index < count; ++index) {
          job.Current();
          AXUIElementRef element = (AXUIElementRef)CFArrayGetValueAtIndex((CFArrayRef)windows.value, index);
          if (CFGetTypeID(element) != AXUIElementGetTypeID()) continue;
          SetAXTimeout(element);
          if (AXText(job, element, kAXRoleAttribute) != "AXWindow" || AXText(job, element, kAXSubroleAttribute) != "AXStandardWindow") continue;
          const bool minimized = AXBool(job, element, kAXMinimizedAttribute);
          const Rect bounds = AXBounds(job, element);
          const std::string title = AXText(job, element, kAXTitleAttribute);
          const QuartzWindow *match = nullptr;
          bool ambiguous = false;
          for (const auto &candidate : quartz) {
            if (candidate.pid != app.pid || std::abs(candidate.bounds.x - bounds.x) > 3 || std::abs(candidate.bounds.y - bounds.y) > 3 ||
                std::abs(candidate.bounds.width - bounds.width) > 3 || std::abs(candidate.bounds.height - bounds.height) > 3 ||
                (!candidate.title.empty() && !title.empty() && candidate.title != title)) continue;
            if (match) { ambiguous = true; break; }
            match = &candidate;
          }
          if (ambiguous) continue;
          std::shared_ptr<Window> known;
          for (const auto &prior : previous) {
            if (prior->application.pid == app.pid && prior->application.started == app.started &&
                ((match && prior->number == match->number) || CFEqual(prior->element, element))) { known = prior; break; }
          }
          // 首次发现的最小化窗口没有公开 API 可证明 Space 归属，不能猜测并迁移。
          if (!match && !(minimized && known)) continue;
          if (!known) {
            const std::string identity = "mac:" + std::to_string(job.epoch) + ":" + std::to_string(job.space) + ":" + std::to_string(nextIdentity.fetch_add(1));
            known = std::make_shared<Window>(element, app, match->number, bounds, identity);
          }
          if (focused.value && CFEqual(element, focused.value)) known->lastActive = now;
          const bool onDisplay = OnDisplay(bounds, job.bounds);
          job.windows.push_back({known, title, minimized, onDisplay});
          next.emplace(known->id, known);
        }
      }
      job.Current();
      { std::lock_guard<std::mutex> lock(registryMutex); job.Current(); registry = std::move(next); }
    };
    job->complete = [](napi_env env, Job &job) {
      napi_value result; Check(napi_create_array_with_length(env, job.windows.size(), &result));
      for (size_t index = 0; index < job.windows.size(); ++index) {
        const auto &item = job.windows[index]; const auto &window = item.window;
        napi_value value = Object(env);
        Set(env, value, "id", Text(env, window->id)); Set(env, value, "appId", Text(env, window->application.path));
        Set(env, value, "target", Text(env, window->application.path)); Set(env, value, "name", Text(env, window->application.name));
        Set(env, value, "title", Text(env, item.title)); Set(env, value, "minimized", Bool(env, item.minimized));
        Set(env, value, "onDesktopDisplay", Bool(env, item.onDisplay)); Set(env, value, "lastActive", Number(env, window->lastActive.load()));
        Check(napi_set_element(env, result, index, value));
      }
      return result;
    };
    return Queue(env, std::move(job), "macOS desktop window list");
  });
}

}  // namespace desktop_macos
