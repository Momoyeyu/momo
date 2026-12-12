/** The built-in avatar needs no ZIP decoder. Custom avatars and backups share one on demand. */
export async function loadArchive(data: Blob | ArrayBuffer) {
  const { default: JSZip } = await import("jszip");
  return JSZip.loadAsync(data);
}
