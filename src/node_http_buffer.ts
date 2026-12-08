import type { ServerResponse } from 'node:http';
import * as DeclaredPlans from '@perfpatch/core/declared_plans.js';
import * as Report from '@perfpatch/core/report.js';
import { ResponseRewriter } from '@perfpatch/core/response_rewriter.js';
import type { ChunkCallback, IResponseMethods } from './node_http_response.js';


export class NodeHttpBuffer
{
	private readonly res: ServerResponse;
	private readonly original_methods: IResponseMethods;
	private readonly rewriter: ResponseRewriter;

	// The status of the response when the buffering began.
	private readonly status: number;

	private readonly chunks: Buffer[] = [];
	private bytes = 0;


	public constructor(res: ServerResponse, original_methods: IResponseMethods, rewriter: ResponseRewriter)
	{
		this.res = res;
		this.original_methods = original_methods;
		this.rewriter = rewriter;
		this.status = res.statusCode;
	}


	// Whether the handler set another status since the buffering began.
	public hasNewStatus(): boolean
	{
		return this.res.statusCode !== this.status;
	}


	public store(chunk: Buffer): void
	{
		this.chunks.push(chunk);
		this.bytes += chunk.length;
	}


	// Whether the stored chunks exceed MAX_HTML_BYTES.
	public isOverLimit(): boolean
	{
		return this.bytes > ResponseRewriter.MAX_HTML_BYTES;
	}


	// Sends the page rewritten, with the report and the Content-Length of the new body.
	public sendPage(callback: ChunkCallback | null): void
	{
		const body = Buffer.concat(this.chunks);

		// The handler can set the declared header after its first write, while the page is
		// buffered.
		this.res.removeHeader(DeclaredPlans.HEADER_NAME);

		const result = this.rewriter.rewrite(body);

		this.res.setHeader(Report.HEADER_NAME, result.report);

		// Node destroys the socket when the Content-Length differs from the length of the body.
		if (this.res.hasHeader('transfer-encoding'))
			this.res.removeHeader('content-length');
		else
			this.res.setHeader('content-length', String(result.body.length));

		this.sendHead();

		if (callback === null)
			this.original_methods.end(result.body);
		else
			this.original_methods.end(result.body, callback);
	}


	// Sends the head with `reason` in the report and the chunks so far, and leaves the response
	// open for the rest.
	public passThrough(reason: Report.LUnchangedReason): void
	{
		this.res.setHeader(Report.HEADER_NAME, Report.getUnchanged(reason));
		this.sendHead();

		for (const chunk of this.chunks)
			this.original_methods.write(chunk);
	}


	// Ends the response with the chunks so far, unchanged, and `reason` in the report.
	public endUnchanged(reason: Report.LUnchangedReason): void
	{
		this.res.setHeader(Report.HEADER_NAME, Report.getUnchanged(reason));
		this.sendHead();
		this.original_methods.end(Buffer.concat(this.chunks));
	}


	private sendHead(): void
	{
		if (this.res.statusMessage !== '')
			this.original_methods.writeHead(this.res.statusCode, this.res.statusMessage);
		else
			this.original_methods.writeHead(this.res.statusCode);
	}
}
