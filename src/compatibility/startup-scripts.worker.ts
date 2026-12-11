import { adaptAuthorWindow } from './author-window';

// Parse source only. Script execution and lifecycle callbacks stay in the frame.
self.onmessage = async ({ data }: MessageEvent<string[]>) => {
    for (const [index, source] of data.entries()) {
        let adapted: string | undefined;
        try { adapted = await adaptAuthorWindow(source); }
        catch { /* The frame repeats failed parses on the normal error path. */ }
        self.postMessage({ index, adapted });
    }
};
