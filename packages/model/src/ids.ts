/** 文件和節點的 ID：UUID（只含十六進位和連字號，符合 Rust 端的 ID 規則）。 */
export function newId(): string {
  return crypto.randomUUID()
}
