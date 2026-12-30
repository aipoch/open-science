export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string' || !result.includes(';base64,'))
        return reject(new Error('Invalid file encoding'))
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.onabort = () => reject(new Error('File read cancelled'))
    reader.readAsDataURL(blob)
  })
}
