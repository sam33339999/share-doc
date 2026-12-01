/** 連線時遇到、重試也沒用的錯誤（例如 E2EE 還沒設定金鑰）。code 會放進 SyncStatus。 */
export class SyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
