import { mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MultipartBody } from '@todoist/sdk-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({
    apiRequest: vi.fn(),
    authorizedDownload: vi.fn(),
    postUpload: vi.fn(),
    putUpload: vi.fn(),
}))

vi.mock('./api.js', () => apiMocks)

const ID = '3e7bbd8c-907b-4b10-9160-9b820d5ce255'
const DOC_ID = 'dfb46f8e-4d2d-4c7e-b478-4f07d2c34f18'
const BASE = 'https://test.outline.com'

function attachment(overrides: Record<string, unknown> = {}) {
    return {
        id: ID,
        name: 'note.txt',
        contentType: 'text/plain',
        size: 5,
        documentId: DOC_ID,
        url: `/api/files.get?key=uploads/${ID}/note.txt`,
        ...overrides,
    }
}

describe('attachment helpers', () => {
    it('parses IDs from UUIDs, redirect paths and full URLs', async () => {
        const { parseAttachmentId } = await import('./attachments.js')
        expect(parseAttachmentId(ID.toUpperCase())).toBe(ID)
        expect(parseAttachmentId(`/api/attachments.redirect?id=${ID}`)).toBe(ID)
        expect(parseAttachmentId(`${BASE}/api/attachments.redirect?foo=1&id=${ID}`)).toBe(ID)
        expect(() => parseAttachmentId('nonsense')).toThrow('Not an attachment ID or link')
    })

    it('builds image markdown for images and sized links for files', async () => {
        const { attachmentMarkdown } = await import('./attachments.js')
        expect(attachmentMarkdown(attachment({ contentType: 'image/png', name: 'a.png' }))).toBe(
            `![a.png](/api/attachments.redirect?id=${ID})`,
        )
        expect(attachmentMarkdown(attachment({ name: 'a [draft].pdf', size: 1234 }))).toBe(
            `[a draft.pdf 1234](/api/attachments.redirect?id=${ID})`,
        )
    })

    it('extracts linked attachments and images once each, in order', async () => {
        const { extractLinkedAttachments } = await import('./attachments.js')
        const other = '0d4fff26-6b65-4873-ae45-a79647413550'
        const text = [
            'Intro [a normal link](https://example.com)',
            `[Door schedule rev B.pdf 3000](/api/attachments.redirect?id=${ID})`,
            ` ![dot.png](${BASE}/api/attachments.redirect?id=${other} "title")`,
            `[again 1](/api/attachments.redirect?id=${ID})`,
            `[no size](/api/attachments.redirect?id=${other.replace('0d', '1d')})`,
        ].join('\n\n')

        expect(extractLinkedAttachments(text)).toEqual([
            {
                id: ID,
                name: 'Door schedule rev B.pdf',
                size: 3000,
                type: 'file',
                url: `/api/attachments.redirect?id=${ID}`,
            },
            {
                id: other,
                name: 'dot.png',
                size: null,
                type: 'image',
                url: `${BASE}/api/attachments.redirect?id=${other}`,
            },
            {
                id: other.replace('0d', '1d'),
                name: 'no size',
                size: null,
                type: 'file',
                url: `/api/attachments.redirect?id=${other.replace('0d', '1d')}`,
            },
        ])
    })

    it('reads escaped and nested brackets in labels', async () => {
        const { extractLinkedAttachments } = await import('./attachments.js')
        const other = ID.replace('3e', '4e')
        const text = [
            `[plan \\[final\\].pdf 12](/api/attachments.redirect?id=${ID})`,
            `![dot [x] y](/api/attachments.redirect?id=${other})`,
        ].join('\n\n')
        expect(extractLinkedAttachments(text).map((a) => [a.name, a.size, a.type])).toEqual([
            ['plan [final].pdf', 12, 'file'],
            ['dot [x] y', null, 'image'],
        ])
    })

    it('ignores attachment links inside inline and fenced code', async () => {
        const { extractLinkedAttachments } = await import('./attachments.js')
        const link = `[example 1](/api/attachments.redirect?id=${ID})`
        const text = ['`' + link + '`', '```', link, '```', '    ' + link].join('\n\n')
        expect(extractLinkedAttachments(text)).toEqual([])
    })

    it('reads file names from Content-Disposition, keeping only the base name', async () => {
        const { fileNameFromDisposition } = await import('./attachments.js')
        expect(fileNameFromDisposition('attachment; filename="a b.pdf"')).toBe('a b.pdf')
        expect(
            fileNameFromDisposition(
                `inline; filename="x.pdf"; filename*=UTF-8''%E9%97%A8%E8%A1%A8.pdf`,
            ),
        ).toBe('门表.pdf')
        expect(fileNameFromDisposition('attachment; filename="../../etc/passwd"')).toBe('passwd')
        expect(fileNameFromDisposition('attachment; filename=".."')).toBeUndefined()
        expect(fileNameFromDisposition(null)).toBeUndefined()
    })

    it('strips control characters from server-supplied names', async () => {
        const { fileNameFromDisposition, sanitizeFileName } = await import('./attachments.js')
        expect(fileNameFromDisposition('attachment; filename="\u001b[31mred.txt"')).toBe(
            '[31mred.txt',
        )
        expect(sanitizeFileName('a\u0000b\u007fc\n.txt')).toBe('abc.txt')
        expect(sanitizeFileName('\u001b')).toBeUndefined()
    })

    it('falls back to the storage key in the served URL for the file name', async () => {
        const { fileNameFromUrl } = await import('./attachments.js')
        expect(
            fileNameFromUrl(
                'https://bucket.s3.amazonaws.com/uploads/u1/a1/Site%20plan.pdf?X-Amz-Signature=s',
            ),
        ).toBe('Site plan.pdf')
        expect(fileNameFromUrl(`${BASE}/api/files.get?key=uploads/u1/a1/a%25b.pdf`)).toBe('a%b.pdf')
        expect(fileNameFromUrl(`${BASE}/api/files.get?sig=signed`)).toBeUndefined()
        expect(fileNameFromUrl('not a url')).toBeUndefined()
    })

    it('guesses content types from extensions', async () => {
        const { guessContentType } = await import('./attachments.js')
        expect(guessContentType('A.PDF')).toBe('application/pdf')
        expect(guessContentType('photo.jpeg')).toBe('image/jpeg')
        expect(guessContentType('drawing.dwg')).toBe('application/octet-stream')
    })
})

describe('uploadAttachment', () => {
    let dir: string
    let file: string

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), `ol-attach-${process.pid}-`))
        file = join(dir, 'note.txt')
        await writeFile(file, 'hello')
        apiMocks.apiRequest.mockReset()
        apiMocks.postUpload.mockReset()
        apiMocks.putUpload.mockReset()
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    async function posted(): Promise<{ url: string; contentType: string; text: string }> {
        const [url, multipart] = apiMocks.postUpload.mock.calls[0] as [string, MultipartBody]
        expect(multipart).toBeInstanceOf(MultipartBody)
        // A `Blob` has a known length: a presigned S3 POST rejects a chunked body.
        expect(multipart.body).toBeInstanceOf(Blob)
        const text = await (multipart.body as Blob).text()
        return { url, contentType: multipart.contentType, text }
    }

    it('registers the attachment then posts the form to the upload URL', async () => {
        apiMocks.apiRequest.mockResolvedValueOnce({
            data: {
                mode: 'post',
                uploadUrl: '/api/files.create',
                form: { key: 'uploads/x/note.txt', sig: 'signed' },
                attachment: attachment(),
            },
        })
        apiMocks.postUpload.mockResolvedValueOnce(undefined)

        const { uploadAttachment } = await import('./attachments.js')
        const result = await uploadAttachment({ filePath: file, documentId: DOC_ID })

        expect(apiMocks.apiRequest).toHaveBeenCalledWith('attachments.create', {
            name: 'note.txt',
            documentId: DOC_ID,
            contentType: 'text/plain',
            size: 5,
            preset: 'documentAttachment',
        })
        const { url, contentType, text } = await posted()
        expect(url).toBe('/api/files.create')
        expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
        expect(text).toContain('name="sig"\r\n\r\nsigned\r\n')
        expect(text).toContain('filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n')
        expect(result).toMatchObject({ id: ID, name: 'note.txt', size: 5 })
    })

    it('posts just the file when Outline sends no form fields', async () => {
        apiMocks.apiRequest.mockResolvedValueOnce({
            data: { mode: 'post', uploadUrl: '/api/files.create', attachment: attachment() },
        })
        apiMocks.postUpload.mockResolvedValueOnce(undefined)

        const { uploadAttachment } = await import('./attachments.js')
        await uploadAttachment({ filePath: file, documentId: DOC_ID })

        const { contentType, text } = await posted()
        const boundary = contentType.split('boundary=')[1]
        expect(text).toBe(
            [
                `--${boundary}`,
                'Content-Disposition: form-data; name="file"; filename="note.txt"',
                'Content-Type: text/plain',
                '',
                'hello',
                `--${boundary}--`,
                '',
            ].join('\r\n'),
        )
    })

    // A presigned S3 POST ignores any field after the file, so the file goes last.
    it('sends the form fields before the file, with the file name escaped', async () => {
        apiMocks.apiRequest.mockResolvedValueOnce({
            data: {
                mode: 'post',
                uploadUrl: 'https://bucket.s3.amazonaws.com',
                form: { key: 'uploads/x', policy: 'p' },
                attachment: attachment(),
            },
        })
        apiMocks.postUpload.mockResolvedValueOnce(undefined)

        const { uploadAttachment } = await import('./attachments.js')
        await uploadAttachment({ filePath: file, documentId: DOC_ID, name: 'a"b\r\n.txt' })

        const { contentType, text } = await posted()
        const boundary = contentType.split('boundary=')[1]
        expect(text).toBe(
            [
                `--${boundary}`,
                'Content-Disposition: form-data; name="key"',
                '',
                'uploads/x',
                `--${boundary}`,
                'Content-Disposition: form-data; name="policy"',
                '',
                'p',
                `--${boundary}`,
                'Content-Disposition: form-data; name="file"; filename="a%22b%0D%0A.txt"',
                'Content-Type: text/plain',
                '',
                'hello',
                `--${boundary}--`,
                '',
            ].join('\r\n'),
        )
    })

    it('treats a response without a mode as a form upload (older servers)', async () => {
        apiMocks.apiRequest.mockResolvedValueOnce({
            data: {
                uploadUrl: 'https://bucket.s3.amazonaws.com',
                form: { policy: 'p' },
                attachment: attachment(),
            },
        })
        apiMocks.postUpload.mockResolvedValueOnce(undefined)

        const { uploadAttachment } = await import('./attachments.js')
        await uploadAttachment({ filePath: file, documentId: DOC_ID })

        expect((await posted()).url).toBe('https://bucket.s3.amazonaws.com')
        expect(apiMocks.putUpload).not.toHaveBeenCalled()
    })

    it('uses a presigned PUT with the returned headers in put mode', async () => {
        apiMocks.apiRequest.mockResolvedValueOnce({
            data: {
                mode: 'put',
                url: 'https://bucket.s3.amazonaws.com/x?X-Amz-Signature=s',
                headers: { 'x-amz-acl': 'private' },
                attachment: attachment(),
            },
        })
        apiMocks.putUpload.mockResolvedValueOnce(undefined)

        const { uploadAttachment } = await import('./attachments.js')
        await uploadAttachment({
            filePath: file,
            documentId: DOC_ID,
            name: 'renamed.md',
            contentType: 'text/markdown',
        })

        expect(apiMocks.apiRequest.mock.calls[0][1]).toMatchObject({
            name: 'renamed.md',
            contentType: 'text/markdown',
        })
        const [url, init] = apiMocks.putUpload.mock.calls[0]
        expect(url).toBe('https://bucket.s3.amazonaws.com/x?X-Amz-Signature=s')
        expect(init.headers).toEqual({ 'Content-Type': 'text/markdown', 'x-amz-acl': 'private' })
        expect(await (init.body as Blob).text()).toBe('hello')
        expect(apiMocks.postUpload).not.toHaveBeenCalled()
    })

    it('deletes the registered attachment when the transfer fails', async () => {
        apiMocks.apiRequest
            .mockResolvedValueOnce({
                data: { mode: 'post', uploadUrl: '/api/files.create', attachment: attachment() },
            })
            .mockResolvedValueOnce({ data: undefined })
        apiMocks.postUpload.mockRejectedValueOnce(new Error('API error: 413 Payload Too Large'))

        const { uploadAttachment } = await import('./attachments.js')
        await expect(uploadAttachment({ filePath: file, documentId: DOC_ID })).rejects.toThrow(
            'Upload of note.txt failed: API error: 413 Payload Too Large',
        )
        expect(apiMocks.apiRequest).toHaveBeenLastCalledWith('attachments.delete', { id: ID })
    })

    it('fails before any request when the file is missing', async () => {
        const { uploadAttachment } = await import('./attachments.js')
        await expect(
            uploadAttachment({ filePath: join(dir, 'missing.txt'), documentId: DOC_ID }),
        ).rejects.toThrow('File not found')
        await expect(uploadAttachment({ filePath: dir, documentId: DOC_ID })).rejects.toThrow(
            'File not found',
        )
        expect(apiMocks.apiRequest).not.toHaveBeenCalled()
    })
})

describe('downloadAttachment', () => {
    let dir: string
    const cwd = process.cwd()

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), `ol-download-${process.pid}-`))
        process.chdir(dir)
        apiMocks.authorizedDownload.mockReset()
    })

    afterEach(async () => {
        process.chdir(cwd)
        await rm(dir, { recursive: true, force: true })
    })

    async function downloadAttachmentLater() {
        const { downloadAttachment } = await import('./attachments.js')
        return downloadAttachment(ID, { output: `${dir}/` })
    }

    function serveFile(content: string, disposition = 'attachment; filename="a.txt"') {
        apiMocks.authorizedDownload.mockResolvedValueOnce({
            response: new Response(content, { headers: { 'content-disposition': disposition } }),
            url: `${BASE}/api/files.get?sig=signed`,
        })
    }

    function failingStream(enqueued?: string) {
        return new ReadableStream({
            start(controller) {
                if (enqueued) controller.enqueue(new TextEncoder().encode(enqueued))
                controller.error(new Error('connection reset'))
            },
        })
    }

    it('downloads through attachments.redirect and saves under the server file name', async () => {
        serveFile('content')

        const { downloadAttachment } = await import('./attachments.js')
        const result = await downloadAttachment(`/api/attachments.redirect?id=${ID}`)

        expect(apiMocks.authorizedDownload).toHaveBeenCalledWith(
            `/api/attachments.redirect?id=${ID}`,
        )
        expect(result).toEqual({ id: ID, name: 'a.txt', path: 'a.txt', size: 7 })
        expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('content')
    })

    it('writes into an existing directory passed as --output', async () => {
        serveFile('content')
        const { downloadAttachment } = await import('./attachments.js')
        const result = await downloadAttachment(ID, { output: dir })
        expect(result.path).toBe(join(dir, 'a.txt'))
    })

    it('refuses to overwrite unless forced, and keeps the existing file', async () => {
        await writeFile(join(dir, 'a.txt'), 'original')
        serveFile('new')
        const { downloadAttachment } = await import('./attachments.js')
        await expect(downloadAttachment(ID)).rejects.toThrow('File already exists: a.txt')
        expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('original')

        serveFile('new')
        await downloadAttachment(ID, { force: true })
        expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('new')
    })

    it('keeps an existing file when the response stream fails before the file opens', async () => {
        await writeFile(join(dir, 'a.txt'), 'original')
        apiMocks.authorizedDownload.mockResolvedValueOnce({
            response: new Response(failingStream(), {
                headers: { 'content-disposition': 'attachment; filename="a.txt"' },
            }),
            url: `${BASE}/api/x`,
        })
        const { downloadAttachment } = await import('./attachments.js')
        await expect(downloadAttachment(ID)).rejects.toThrow()
        expect(await readFile(join(dir, 'a.txt'), 'utf-8')).toBe('original')
    })

    // The response can fail before the file has finished opening. The file
    // then appears after the clean-up ran, unless the clean-up waits for it.
    // One failure rarely loses that race, so run many at once.
    it('removes the partial new file when the response stream fails', async () => {
        const downloads = Array.from({ length: 200 }, (_, i) => {
            apiMocks.authorizedDownload.mockResolvedValueOnce({
                response: new Response(failingStream('part'), {
                    headers: { 'content-disposition': `attachment; filename="f${i}.txt"` },
                }),
                url: `${BASE}/api/x`,
            })
            return downloadAttachmentLater()
        })
        const results = await Promise.allSettled(downloads)

        const reasons = results.map((result) =>
            result.status === 'rejected' ? (result.reason as Error).message : 'downloaded',
        )
        expect(new Set(reasons)).toEqual(
            new Set([`Download of attachment ${ID} failed: connection reset`]),
        )
        expect(await readdir(dir)).toEqual([])
    })

    it('creates a missing folder when --output ends in a slash', async () => {
        serveFile('content')
        const { downloadAttachment } = await import('./attachments.js')
        const result = await downloadAttachment(ID, { output: './new/nested/' })
        expect(result.path).toBe(join('new', 'nested', 'a.txt'))
        expect(await readFile(join(dir, 'new', 'nested', 'a.txt'), 'utf-8')).toBe('content')
    })

    it('says the folder is missing instead of a raw ENOENT', async () => {
        serveFile('content')
        const { downloadAttachment } = await import('./attachments.js')
        await expect(downloadAttachment(ID, { output: './missing/a.txt' })).rejects.toThrow(
            'Folder does not exist: ./missing',
        )
    })

    it('names the file from the served URL when there is no Content-Disposition', async () => {
        apiMocks.authorizedDownload.mockResolvedValueOnce({
            response: new Response('pdf'),
            url: 'https://bucket.s3.amazonaws.com/uploads/u/a/plan.pdf?s=1',
        })
        const { downloadAttachment } = await import('./attachments.js')
        const result = await downloadAttachment(ID)
        expect(result.name).toBe('plan.pdf')
    })

    it('keeps a dangling symlink when the response stream fails before the file opens', async () => {
        await symlink(join(dir, 'nowhere.txt'), join(dir, 'a.txt'))
        apiMocks.authorizedDownload.mockResolvedValueOnce({
            response: new Response(failingStream(), {
                headers: { 'content-disposition': 'attachment; filename="a.txt"' },
            }),
            url: `${BASE}/api/x`,
        })
        const { downloadAttachment } = await import('./attachments.js')
        await expect(downloadAttachment(ID)).rejects.toThrow()
        expect(await readlink(join(dir, 'a.txt'))).toBe(join(dir, 'nowhere.txt'))
    })

    it('reports Outline errors such as a missing attachment', async () => {
        apiMocks.authorizedDownload.mockRejectedValueOnce(new Error('API error: Not found'))
        const { downloadAttachment } = await import('./attachments.js')
        await expect(downloadAttachment(ID)).rejects.toThrow(
            `Download of attachment ${ID} failed: API error: Not found`,
        )
    })
})
