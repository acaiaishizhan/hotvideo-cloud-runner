export class WorkbenchError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message); this.name = 'WorkbenchError'; this.code = code;
    this.status = status; this.details = details;
  }
}
export function fail(code, message, status = 400, details) {
  throw new WorkbenchError(code, message, status, details);
}
export function publicError(error) {
  if (error instanceof WorkbenchError) return { ok: false, error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
  if (error?.validation) return { ok: false, error: { code: 'INVALID_INPUT', message: '输入不符合接口契约；未执行写入。', details: error.validation } };
  if (error?.code === 'SQLITE_BUSY') return { ok: false, error: { code: 'STORE_BUSY', message: '记录库忙；草稿未丢失，请查操作回执后再试。' } };
  return { ok: false, error: { code: 'INTERNAL_ERROR', message: '操作失败；请保留草稿并查看本地终端错误。' } };
}
