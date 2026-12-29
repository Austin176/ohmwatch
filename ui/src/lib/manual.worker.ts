import { extractText } from 'unpdf';

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const { text } = await extractText(new Uint8Array(data), { mergePages: false });
    self.postMessage(text);
  } catch {
    self.postMessage(null);
  }
};
