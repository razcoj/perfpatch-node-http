import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IConfig } from '@perfpatch/core/config.js';
import * as Log from '@perfpatch/core/log.js';
import { Perfpatch } from '@perfpatch/core/perfpatch.js';
import { NodeHttpInterceptor, type RouteReaderCallback } from './node_http_interceptor.js';
import * as NodeHttpRequest from './node_http_request.js';

export type { PlanInput } from '@perfpatch/core/compiler.js';
export type { IConditionsConfig } from '@perfpatch/core/conditions.js';
export type { IConfig, ICopiesConfig } from '@perfpatch/core/config.js';
export type { IRequest } from '@perfpatch/core/incoming_request.js';
export type { ITargetConfig, RequestPredicate } from '@perfpatch/core/target.js';
export type { RouteReaderCallback } from './node_http_interceptor.js';

export interface INodeHttpConfig extends IConfig
{
	// Returns the route pattern of the request, for the `route` conditions of the targets. The
	// default reads `req.route.path`, which Express sets.
	route?: RouteReaderCallback;
}

export type HandlerCallback = (req: IncomingMessage, res: ServerResponse, ...rest: unknown[]) => unknown;

export type NextCallback = (error?: unknown) => void;

const EXTRA_KEYS = ['route'];


export class NodeHttp
{
	private readonly perfpatch: Perfpatch;
	private readonly route_reader: RouteReaderCallback;


	public constructor(config: INodeHttpConfig)
	{
		if (config.route !== undefined && typeof config.route !== 'function')
			throw new TypeError('The route of the config is not a function.');

		this.perfpatch = new Perfpatch(config, EXTRA_KEYS);
		this.route_reader = config.route ?? NodeHttpRequest.readExpressRoute;
	}


	public wrap(handle: HandlerCallback): (req: IncomingMessage, res: ServerResponse, ...rest: unknown[]) => Promise<void>
	{
		return async (req: IncomingMessage, res: ServerResponse, ...rest: unknown[]): Promise<void> =>
		{
			if (this.trySendCopy(req, res))
				return;

			const interceptor = this.interceptResponse(req, res);

			try
			{
				await handle(req, res, ...rest);
			}
			catch (error)
			{
				interceptor?.endUnchanged('error');

				throw error;
			}
		};
	}


	public createMiddleware(): (req: IncomingMessage, res: ServerResponse, next: NextCallback) => void
	{
		return (req: IncomingMessage, res: ServerResponse, next: NextCallback): void =>
		{
			if (this.trySendCopy(req, res))
				return;

			this.interceptResponse(req, res);
			next();
		};
	}


	///////////////////////////////////////////////////////////////////////////////////
	// The steps of a request.
	///////////////////////////////////////////////////////////////////////////////////

	private trySendCopy(req: IncomingMessage, res: ServerResponse): boolean
	{
		if (!NodeHttpRequest.isGet(req))
			return false;

		try
		{
			const copy_response = this.perfpatch.serveCopy(req.url ?? '/');

			if (copy_response === null)
				return false;

			const headers: Record<string, string> = Object.fromEntries(copy_response.headers);

			headers['content-length'] = String(Buffer.byteLength(copy_response.body, 'utf8'));
			res.writeHead(copy_response.status, headers);
			res.end(copy_response.body);

			return true;
		}
		catch (error)
		{
			const key = 'a copy was not sent';

			this.perfpatch.settings.log(key + ': ' + Log.getMessage(error), key);

			return false;
		}
	}


	// Puts a NodeHttpInterceptor on the response of a GET.
	private interceptResponse(req: IncomingMessage, res: ServerResponse): NodeHttpInterceptor | null
	{
		if (!NodeHttpRequest.isGet(req))
			return null;

		return new NodeHttpInterceptor(this.perfpatch, this.route_reader, req, res);
	}
}
