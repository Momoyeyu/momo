/** Load the ZIP reader only when transferring backup data. */
export async function loadArchive(data: Blob | ArrayBuffer) {
  const { default: JSZip } = await import("jszip");
  return JSZip.loadAsync(data);
}
