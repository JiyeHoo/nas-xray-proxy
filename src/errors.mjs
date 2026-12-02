export class AppError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const invalid = message => new AppError(400, 'INVALID_INPUT', message)
export const missing = message => new AppError(404, 'NOT_FOUND', message)
export const conflict = message => new AppError(409, 'CONFLICT', message)

export function publicError(error) {
  if (error instanceof AppError) return error
  // Xray can emit secrets in diagnostics. The manager maps those to stable codes.
  const messages = {
    409: '代理端口已被占用，原设置仍可使用。',
    422: 'Xray 配置校验失败，请检查节点与分流设置。',
    502: '新代理配置启动失败，请检查运行状态与最近记录。',
    503: '独立 Xray 当前不可用，请检查运行状态。',
  }
  const status = error?.status ?? error?.statusCode
  if (Object.hasOwn(messages, status) && typeof error?.code === 'string' && /^[A-Z_]{3,48}$/.test(error.code)) {
    const reason = {
      XRAY_ROLLED_BACK: '新配置启动失败，已自动恢复原来的代理。',
      XRAY_ROLLBACK_FAILED: '新配置与恢复均失败，请检查端口和运行记录。',
    }[error.code]
    return new AppError(Number(status), error.code, reason ?? messages[status])
  }
  return new AppError(500, 'INTERNAL_ERROR', '操作未完成，请查看代理运行状态。')
}
