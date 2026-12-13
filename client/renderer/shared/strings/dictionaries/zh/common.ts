import { uiCopy, uiCopyErrors } from '../../../../../../shared/ui-copy'

export const common = {
  brand: {
    name: '唤生',
    fullName: '唤生桌面'
  },
  common: {
    videoQueue: {
      waiting: '视频排队中',
      rate_limited: '服务繁忙，等待重试',
      blocked: '正在向供应商核对进度'
    },
    moreActions: '更多操作',
    creationDetails: '制作资料',
    companionControl: {
      title: '生活区',
      show: '显示生活区',
      left: '左侧',
      right: '右侧',
      saveFailed: '保存生活区显示设置失败，请重试'
    },
    saving: uiCopy.saving,
    cancel: '取消',
    clear: '清除',
    close: '关闭',
    copied: uiCopy.copied,
    copyFailed: uiCopy.copyFailed,
    loading: uiCopy.loading,
    maximize: '最大化',
    minimize: '最小化',
    remove: '移除',
    restore: '还原',
    retry: uiCopy.retry,
    pageSaveFailed: '未能保存当前页面和草稿，请保留此窗口并稍后重试。',
    inputSyncFailed: '输入状态未同步。请在录音、上传和发送结束后再切换模式。',
    pageRestoreFailed: '页面恢复失败',
    pickDate: '选择日期',
    datePicker: { year: '年', month: '月', day: '日' },
    imagePick: { tooLarge: '图片太大，请换一张较小的图片', readFailed: '无法读取所选图片，请重试' },
    processing: uiCopy.processing,
    // 中性措辞取自根 shared/ui-copy.ts，与手机端逐字一致。
    operationFailed: uiCopy.operationFailed,
    saveChanges: '保存修改',
    unsavedChanges: '未保存修改',
    keepMyEdits: '已核对，保留我的修改',
    forget: '忘记',
    changedElsewhere: '资料已在其他设备修改，请核对最新内容。',
    back: '返回',
    previous: '上一页',
    next: '下一页',
    loadMore: '加载更多',
    totalItems: (count: number) => `共 ${count} 项`,
    pageOf: (page: number, total: number) => `第 ${page} / ${total} 页`
  },
  notifications: {
    region: '通知',
    hide: '隐藏',
    show: '显示',
    more: (count: number) => `另外 ${count} 条通知`,
    clearAll: '全部清除',
    dismiss: '关闭通知',
    details: '详情',
    copyDetail: '复制详情',
    errors: {
      byKind: uiCopyErrors,
      storage: {
        read: '部分本机数据无法读取，已跳过受影响的内容。',
        write: '未能保存本机数据，关闭窗口后可能丢失更改。请检查可用空间与权限。',
        remove: '部分本机数据未能清理，请检查存储权限。'
      },
      requestNotSaved: '未能保存请求编号。为避免重复创建，暂未提交，请检查本机存储后重试。',
      requestNotCleared: '已提交，但本机记录未能清除。再次创建前请先核对任务。',
      preferenceFailed: '设置未能保存到本机，请重试。',
      preferenceSyncFailed: '设置同步未完成，待同步的修改会保留在本机。',
      methodNotAllowed: (brandFullName: string) =>
        `暂时无法完成操作，请稍后重试。如果持续出现，请检查 ${brandFullName} 是否需要更新。`,
      microphonePermission: '麦克风权限已被拒绝。'
    },
    voice: {
      invalidTitle: '音色已失效',
      invalidMessage: (name: string) =>
        `你之前选的音色「${name}」已不可用，已临时改用默认音色，请在「伙伴 → 声音」中重新选择。`,
      invalidAction: '选择声音'
    },
    system: {
      view: '查看',
      scheduledTask: '定时任务',
      imageReady: '图片已生成，点击查看',
      videoReady: '视频已生成，点击查看'
    }
  },
  errors: {
    boundaryTitle: '界面出错了',
    boundaryDesc: '此视图遇到意外错误。你的对话和设置是安全的。',
    reloadWindow: '重新加载窗口'
  },
  ui: {
    lightbox: {
      galleryImage: (n: number) => `第 ${n} 张图片`,
      preview: '媒体预览',
      backdropAria: '点击背景关闭',
      closePreview: '关闭预览',
      zoomIn: '放大',
      zoomOut: '缩小',
      zoomReset: '重置',
      zoomPercent: (n: number) => `${n}%`,
      zoomHint: '滚轮缩放 · 拖动平移 · 双击放大/还原'
    },
    player: {
      playFailed: '播放失败，请重试',
      fullscreen: '全屏',
      mute: '静音',
      pause: '暂停',
      play: '播放',
      progress: '播放进度',
      unmute: '取消静音'
    },
    search: {
      submit: '搜索',
      clear: '清除搜索'
    }
  }
}
