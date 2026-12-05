import type { ServerResponse } from 'node:http';

export type ChunkCallback = () => void;

// The chunk and the callback of a call of write() or end(), in any of Node's orders of the
// arguments.
export interface IChunkArguments
{
	chunk: Buffer | null;
	callback: ChunkCallback | null;
}

export interface IResponseMethods
{
	writeHead: (...args: unknown[]) => unknown;
	write: (...args: unknown[]) => boolean;
	end: (...args: unknown[]) => unknown;
	flushHeaders: () => void;
}


// Binds writeHead(), write(), end() and flushHeaders() of res to it, so that they still send
// through res after replaceMethods() put other methods on it.
export function bindMethods(res: ServerResponse): IResponseMethods
{
	const methods = res as unknown as IResponseMethods;

	return {
		writeHead: methods.writeHead.bind(res),
		write: methods.write.bind(res),
		end: methods.end.bind(res),
		flushHeaders: methods.flushHeaders.bind(res),
	};
}


// Puts `methods` on res as own properties, in place of its writeHead(), write(), end() and
// flushHeaders().
export function replaceMethods(res: ServerResponse, methods: IResponseMethods): void
{
	const res_methods = res as unknown as IResponseMethods;

	res_methods.writeHead = methods.writeHead;
	res_methods.write = methods.write;
	res_methods.end = methods.end;
	res_methods.flushHeaders = methods.flushHeaders;
}


// Sets the status, the status message and the headers that the handler passed to writeHead() on
// res, with setHeader(). Node's own writeHead() merges its headers with the ones set with
// setHeader(), and the values passed to writeHead() take precedence. setHeader() here has the same
// result, because it overwrites a header of the same name. An array contains pairs, flat or nested.
export function setHead(res: ServerResponse, args: unknown[]): void
{
	const [status, second, third] = args;

	if (typeof status === 'number')
		res.statusCode = status;

	let headers = second;

	if (typeof second === 'string')
	{
		res.statusMessage = second;
		headers = third;
	}

	if (Array.isArray(headers))
	{
		if (headers.length > 0 && Array.isArray(headers[0]))
		{
			for (const pair of headers as unknown[][])
			{
				res.setHeader(
					String(pair[0]),
					getHeaderValue(pair[1])
				);
			}
		}
		else
		{
			for (let index = 0; index + 1 < headers.length; index += 2)
			{
				res.setHeader(
					String(headers[index]),
					getHeaderValue(headers[index + 1])
				);
			}
		}

		return;
	}

	if (typeof headers !== 'object' || headers === null)
		return;

	for (const [name, value] of Object.entries(headers))
	{
		if (value !== undefined)
			res.setHeader(name, getHeaderValue(value));
	}
}


// Reads the chunk, with its encoding, and the callback from the arguments of write() or end().
export function readChunk(args: unknown[]): IChunkArguments
{
	const [first, second, third] = args;

	const encoding = typeof second === 'string'
		? second
		: undefined;

	const chunk = first === undefined || first === null || typeof first === 'function'
		? null
		: getBuffer(first, encoding);

	return { chunk, callback: findCallback(first, second, third) };
}


// Reads a header of res as one string.
export function getHeader(res: ServerResponse, name: string): string | null
{
	const value = res.getHeader(name);

	if (value === undefined)
		return null;

	return Array.isArray(value)
		? value.join(', ')
		: String(value);
}


///////////////////////////////////////////////////////////////////////////////////
// The values of the arguments.
///////////////////////////////////////////////////////////////////////////////////

function getHeaderValue(value: unknown): string | number | readonly string[]
{
	if (typeof value === 'number' || typeof value === 'string')
		return value;

	if (Array.isArray(value))
		return value.map((one) => String(one));

	return String(value);
}


function getBuffer(chunk: unknown, encoding: string | undefined): Buffer
{
	if (Buffer.isBuffer(chunk))
		return chunk;

	if (typeof chunk === 'string')
		return Buffer.from(chunk, encoding as BufferEncoding | undefined);

	if (chunk instanceof Uint8Array)
		return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

	return Buffer.from(String(chunk));
}


function findCallback(...candidates: unknown[]): ChunkCallback | null
{
	for (const candidate of candidates)
	{
		if (typeof candidate === 'function')
			return candidate as ChunkCallback;
	}

	return null;
}
