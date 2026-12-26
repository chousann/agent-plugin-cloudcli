// ============================================================
// multipart —— multipart/form-data 极简解析器（资产上传/文件树上传共用）
//
// 只服务本插件两处上传端点：字段值（文本）+ 文件（filename + Buffer）。
// 边界取 Content-Type 参数；逐段切分；不Streaming（上限 200MB 由路由限）。
// ============================================================

/**
 * @param {string} contentType 请求头 Content-Type 原文
 * @param {Buffer} body 已聚合的请求体
 * @returns {{ fields: Record<string,string>, files: Array<{field:string, filename:string, contentType:string, data:Buffer}> } | null}
 */
export function parseMultipart(contentType, body) {
    const m = String(contentType ?? '').match(/boundary=(?:"([^"]+)"|([^;]+))/i);
    if (!m) return null;
    const boundary = '--' + (m[1] ?? m[2]).trim();
    const bBoundary = Buffer.from(boundary);
    const parts = [];
    let start = body.indexOf(bBoundary);
    while (start !== -1) {
        const next = body.indexOf(bBoundary, start + bBoundary.length);
        if (next === -1) break;
        // 段体 = 边界后 2 字节（\r\n）到下一边界前 2 字节（\r\n）
        let seg = body.subarray(start + bBoundary.length + 2, next - 2);
        const headerEnd = seg.indexOf('\r\n\r\n');
        if (headerEnd !== -1) {
            const headerText = seg.subarray(0, headerEnd).toString('utf8');
            const data = seg.subarray(headerEnd + 4);
            parts.push({ headerText, data });
        }
        start = next;
    }
    const fields = {};
    const files = [];
    for (const part of parts) {
        const nameM = part.headerText.match(/name="([^"]*)"/i);
        const fileM = part.headerText.match(/filename="([^"]*)"/i);
        const typeM = part.headerText.match(/content-type:\s*([^\r\n]+)/i);
        const field = nameM?.[1] ?? '';
        if (fileM) {
            files.push({
                field,
                filename: fileM[1] || 'file',
                contentType: typeM?.[1]?.trim() || 'application/octet-stream',
                data: part.data,
            });
        } else {
            fields[field] = part.data.toString('utf8');
        }
    }
    return { fields, files };
}
