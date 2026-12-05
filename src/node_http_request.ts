import type { IncomingMessage } from 'node:http';
import type { HeaderPairs } from '@perfpatch/core/incoming_request.js';


// Whether the request is a GET.
export function isGet(req: IncomingMessage): boolean
{
	return (req.method ?? 'GET').toUpperCase() === 'GET';
}


// Lists the name and the value of each header of the request. Node lowercases header names and
// joins most repeated headers with ', ', apart from set-cookie, whose value is a list. The list is
// unrolled into pairs here.
export function getHeaders(req: IncomingMessage): HeaderPairs
{
	const headers: Array<[string, string]> = [];

	for (const [name, value] of Object.entries(req.headers))
	{
		if (value === undefined)
			continue;

		if (Array.isArray(value))
		{
			for (const header_value of value)
				headers.push([name, header_value]);
		}
		else
			headers.push([name, value]);
	}

	return headers;
}


// Reads req.route.path, which Express sets on the request once it reached its route.
export function readExpressRoute(req: IncomingMessage): string | null
{
	const route = (req as { route?: unknown }).route;

	if (typeof route !== 'object' || route === null)
		return null;

	const path = (route as { path?: unknown }).path;

	return typeof path === 'string'
		? path
		: null;
}
