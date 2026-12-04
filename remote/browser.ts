export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }

  const focused = document.activeElement
  const input = document.createElement('textarea')
  input.value = text
  input.readOnly = true
  input.style.position = 'fixed'
  input.style.left = '-9999px'
  document.body.append(input)
  try {
    input.select()
    input.setSelectionRange(0, text.length)
    if (!document.execCommand('copy')) {
      throw new Error('复制失败，请长按说明文字手动复制')
    }
  } finally {
    input.remove()
    if (focused instanceof HTMLElement) {
      focused.focus({ preventScroll: true })
    }
  }
}

export async function readImage(
  file: File
): Promise<{ base64: string; type: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; url: string }> {
  const type = (['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const).find(value => value === file.type)
  if (!type) {
    throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片')
  }

  if (file.size > 6 * 1024 * 1024) {
    throw new Error('图片超过 6 MB，请缩小后上传')
  }

  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () =>
      typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('图片无法读取'))
    reader.onerror = () => reject(new Error('图片无法读取'))
    reader.readAsDataURL(file)
  })

  return { base64: url.slice(url.indexOf(',') + 1), type, url }
}

/** 在点击事件中先发起剪贴板写入，等绘图说明返回后再交付内容。 */
export async function copyPreparedText(preparation: Promise<string>): Promise<boolean> {
  let write: Promise<boolean> | undefined
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      const contents = preparation.then(text => new Blob([text], { type: 'text/plain' }))
      // 部分浏览器会在读取数据前拒绝剪贴板权限。
      void contents.catch(() => undefined)
      write = navigator.clipboard.write([new ClipboardItem({ 'text/plain': contents })]).then(
        () => true,
        () => false
      )
    } catch {
      // 说明准备好后仍可用普通文本剪贴板。
    }
  }

  const text = await preparation
  if (write && (await write)) {
    return true
  }
  try {
    await copyText(text)
    return true
  } catch {
    return false
  }
}

/** 签名 URL 只用于取回当前参考，选中的会话可继续使用同一张图片。 */
export async function readReferenceImageUrl(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) {
    throw new Error('暂时无法获取参考图')
  }
  const blob = await response.blob()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () =>
      typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('暂时无法读取参考图'))
    reader.onerror = () => reject(new Error('暂时无法读取参考图'))
    reader.readAsDataURL(blob)
  })
}
