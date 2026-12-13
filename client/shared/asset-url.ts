/** 签名续期不改变资产身份，版本、用途等业务参数仍参与区分。 */
export function assetKey(url: string): string {
  const [path, query] = url.split('#', 1)[0].split(/\?(.*)/s)

  if (!query) {
    return path
  }

  const params = new URLSearchParams(query)
  params.delete('sig')
  params.delete('expires')
  params.sort()

  return params.size ? `${path}?${params}` : path
}
