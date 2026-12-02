export async function request(path, {method = 'GET', body} = {}) {
  const response = await fetch('./api/v1/' + path, {
    method,
    mode: 'same-origin',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? {Accept: 'application/json'} : {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

  let data
  try {
    data = await response.json()
  } catch {
    if (response.status === 401 || response.status === 403 || response.redirected) {
      throw new Error('登录会话已失效，请从 NAS 应用中心重新打开页面。')
    }
    throw new Error('管理服务未返回有效数据，请稍后重试。')
  }

  if (!response.ok) {
    throw new Error(data?.error?.message || '操作失败，请稍后重试。')
  }
  return data
}

export const nodePath = id => 'nodes/' + encodeURIComponent(id)
export const subPath = id => 'subscriptions/' + encodeURIComponent(id)
