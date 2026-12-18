export class WorkflowError extends Error {
  constructor(code, retryable = false) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

export function failureCode(error) {
  if (error instanceof WorkflowError) return error.code;
  if (['EBUSY', 'EPERM', 'EACCES', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE'].includes(error?.code)) return 'local-storage-unavailable';
  return 'unexpected-failure';
}

export function isRecoverableFailure(reason) {
  return ['editor-unavailable', 'editor-changed-before-save', 'other-fields-changed', 'local-storage-unavailable'].includes(reason);
}

// A fresh window can recheck an unavailable browser or identity. A confirmed
// challenge, account mismatch or foreign origin still requires intervention.
export function canRecheckNextWindow(reason) {
  return ['security-state-unavailable', 'account-identity-unavailable'].includes(reason);
}
