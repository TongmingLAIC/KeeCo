// File readers can refill their scratch buffer as soon as the consumer asks for more data.
export async function* reusedUploadChunks(body: Buffer, chunkSize: number) {
  const scratch = Buffer.alloc(chunkSize);
  for (let offset = 0; offset < body.length; offset += chunkSize) {
    const count = body.copy(scratch, 0, offset, offset + chunkSize);
    yield scratch.subarray(0, count);
  }
}
