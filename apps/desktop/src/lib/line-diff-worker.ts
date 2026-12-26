import { lineDiffStats } from "./line-diff-stats";

self.onmessage = ({ data }: MessageEvent<[string, string]>) => {
  self.postMessage(lineDiffStats(...data));
};
