import type { IncomingMessage, ServerResponse } from 'node:http';
import * as DeclaredPlans from '@perfpatch/core/declared_plans.js';
import { isFailure, type IFailure } from '@perfpatch/core/failure.js';
import * as IncomingRequest from '@perfpatch/core/incoming_request.js';
import * as Log from '@perfpatch/core/log.js';
import type { Perfpatch } from '@perfpatch/core/perfpatch.js';
import * as Report from '@perfpatch/core/report.js';
import * as ResponseChecks from '@perfpatch/core/response_checks.js';
import type { ResponseRewriter } from '@perfpatch/core/response_rewriter.js';
import * as Url from '@perfpatch/core/url.js';
import { NodeHttpBuffer } from './node_http_buffer.js';
import * as NodeHttpRequest from './node_http_request.js';
import * as NodeHttpResponse from './node_http_response.js';
import type { IResponseMethods } from './node_http_response.js';

export type RouteReaderCallback = (req: IncomingMessage, res: ServerResponse) => string | null;


export class NodeHttpInterceptor
{
	private readonly perfpatch: Perfpatch;
	private readonly route_reader: RouteReaderCallback;
	private readonly req: IncomingMessage;
	private readonly res: ServerResponse;

	// The writeHead(), write(), end() and flushHeaders() that res had before the interceptor
	// replaced them: Node's, or those of an earlier middleware such as compression().
	private readonly original_methods: IResponseMethods;

	// The buffer of the page while the page is buffered, and null otherwise.
	private page: NodeHttpBuffer | null = null;


	// Replaces writeHead(), write(), end() and flushHeaders() of res with the methods of the
	// interceptor.
	public constructor(perfpatch: Perfpatch, route_reader: RouteReaderCallback, req: IncomingMessage, res: ServerResponse)
	{
		this.perfpatch = perfpatch;
		this.route_reader = route_reader;
		this.req = req;
		this.res = res;
		this.original_methods = NodeHttpResponse.bindMethods(res);

		NodeHttpResponse.replaceMethods(res, {
			writeHead: (...args: unknown[]) => this.onWriteHead(args),
			write: (...args: unknown[]) => this.onWrite(args),
			end: (...args: unknown[]) => this.onEnd(args),
			flushHeaders: () => this.onFlushHeaders(),
		});
	}


	// Ends a buffered page with the chunks so far, unchanged, and `reason` in the report.
	public endUnchanged(reason: Report.LUnchangedReason): void
	{
		if (this.page === null)
			return;

		this.page.endUnchanged(reason);
		this.restoreMethods();
	}


	///////////////////////////////////////////////////////////////////////////////////
	// The methods that replace those of the response.
	///////////////////////////////////////////////////////////////////////////////////

	private onWriteHead(args: unknown[]): ServerResponse
	{
		NodeHttpResponse.setHead(this.res, args);

		if (this.isNewResponse())
			this.onNewResponse();

		if (this.page === null)
			this.original_methods.writeHead(...args);

		return this.res;
	}


	private onWrite(args: unknown[]): boolean
	{
		if (this.isNewResponse())
			this.onNewResponse();

		if (this.page === null)
			return this.original_methods.write(...args);

		const { chunk, callback } = NodeHttpResponse.readChunk(args);

		if (chunk !== null)
			this.page.store(chunk);

		if (this.page.isOverLimit())
		{
			this.page.passThrough('too large');
			this.restoreMethods();
		}

		if (callback !== null)
			process.nextTick(callback);

		return true;
	}


	private onEnd(args: unknown[]): ServerResponse
	{
		if (this.isNewResponse())
			this.onNewResponse();

		if (this.page === null)
		{
			this.original_methods.end(...args);

			return this.res;
		}

		const { chunk, callback } = NodeHttpResponse.readChunk(args);

		if (chunk !== null)
			this.page.store(chunk);

		this.page.sendPage(callback);
		this.restoreMethods();

		return this.res;
	}


	private onFlushHeaders(): void
	{
		if (this.isNewResponse())
			this.onNewResponse();

		if (this.page === null)
			this.original_methods.flushHeaders();
	}


	///////////////////////////////////////////////////////////////////////////////////
	// The new response.
	///////////////////////////////////////////////////////////////////////////////////

	// Whether the handler sends a response that the interceptor has not received: its first send,
	// or a send after it set another status while the page was buffered.
	private isNewResponse(): boolean
	{
		return this.page === null || this.page.hasNewStatus();
	}


	// Receives a new response of the handler: a page in scope is buffered in a NodeHttpBuffer, and
	// any other response goes out through its original methods, with the reason in the report for a
	// page that Perfpatch refuses.
	private onNewResponse(): void
	{
		const content_type = NodeHttpResponse.getHeader(this.res, 'content-type');

		if (content_type === null || !ResponseChecks.isHtml(content_type))
		{
			this.restoreMethods();

			return;
		}

		const declared_header = NodeHttpResponse.getHeader(this.res, DeclaredPlans.HEADER_NAME);

		this.res.removeHeader(DeclaredPlans.HEADER_NAME);

		const rewriter = this.createRewriter(content_type, declared_header);

		if (isFailure(rewriter))
		{
			this.res.setHeader(Report.HEADER_NAME, Report.getUnchanged(rewriter.error));
			this.restoreMethods();

			return;
		}

		this.page = new NodeHttpBuffer(this.res, this.original_methods, rewriter);
	}


	// Creates the rewriter of the page from the request, the route and the head of the response.
	private createRewriter(content_type: string, declared_header: string | null): ResponseRewriter | IFailure<Report.LUnchangedReason>
	{
		try
		{
			const rewriter = this.perfpatch.createRewriter({
				method: this.req.method ?? 'GET',
				url: this.req.url ?? '/',
				headers: NodeHttpRequest.getHeaders(this.req),
				route: this.readRoute(),
				status: this.res.statusCode,
				content_type,
				content_encoding: NodeHttpResponse.getHeader(this.res, 'content-encoding'),
				declared_header,
			});

			if (isFailure(rewriter) && rewriter.error === 'encoded')
			{
				const url_path = Url.encodePath(IncomingRequest.getUrlPath(this.req.url ?? '/'));

				this.perfpatch.settings.log(
					'GET ' + url_path + ' is compressed, so the page passes through unchanged.'
						+ ' Register perfpatch after compression, or set compress: false in Next.js.',
					'a compressed page passes through unchanged'
				);
			}

			return rewriter;
		}
		catch
		{
			return { error: 'error' };
		}
	}


	private readRoute(): string | null
	{
		try
		{
			const route = this.route_reader(this.req, this.res);

			return typeof route === 'string' && route !== ''
				? route
				: null;
		}
		catch (error)
		{
			const key = 'the route reader of the config threw';

			this.perfpatch.settings.log(key + ': ' + Log.getMessage(error), key);

			return null;
		}
	}


	///////////////////////////////////////////////////////////////////////////////////
	// Utilities.
	///////////////////////////////////////////////////////////////////////////////////

	// Puts the original methods back on res, so that the response goes out as the handler sends it.
	private restoreMethods(): void
	{
		this.page = null;
		NodeHttpResponse.replaceMethods(this.res, this.original_methods);
	}
}
