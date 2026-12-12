/** 代理地址里有没有用户名（有才要密码）。只写了「主机:端口」的也按 http 认。 */
export function proxyHasUser(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  try {
    return new URL(text.includes("://") ? text : `http://${text}`).username !== "";
  } catch {
    return false;
  }
}
