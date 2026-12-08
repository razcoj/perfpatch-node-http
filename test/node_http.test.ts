import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { ResponseRewriter } from '@perfpatch/core/response_rewriter.js';
import { NodeHttp, type INodeHttpConfig } from '../src/node_http.js';


const directory = mkdtempSync(join(tmpdir(), 'perfpatch-node-http-'));
const hero_path = join(directory, 'hero.pxdl');

writeFileSync(hero_path, 'code "x()"\nbody_b "<i id=\\"bb\\"></i>"\n\n[/a.js]\nexecution defer');
writeFileSync(join(directory, 'ab.pxdl'), 'code "ab()"');
writeFileSync(join(directory, 'shop.pxdl'), 'code "shop()"');
writeFileSync(join(directory, 'item.pxdl'), 'code "item()"');

const logged: string[] = [];

const perfpatch = new NodeHttp({
	plans: directory,
	dev: true,
	hosts: ['example.com'],
	declared: true,
	log: (line) => { logged.push(line); },
	targets: [
		{ path: '/*', not: { path: ['/other', '/gone'] }, plans: ['hero'] },
		{ cookie: { ab: 'b' }, plans: ['ab'] },
		{ path: '/gone', plans: ['gone'] },
		{ html: 'body.shop', plans: ['shop'] },
		{ route: '/items/:id', plans: ['item'] },
	],
});

const page = '<!DOCTYPE html><html><head><title>t</title></head><body><script src="/a.js" async></script><p>caf\u00E9</p></body></html>';

const rewritten = '<!DOCTYPE html><html><head><script>x()</script><title>t</title></head>'
	+ '<body><script defer src="/a.js"></script><p>caf\u00E9</p><i id="bb"></i></body></html>';

const parts = [page.slice(0, 40), page.slice(40, 90), page.slice(90)];

// The callbacks that the route /callbacks passed to write() and end(), in the order in which they
// ran.
const callbacks: string[] = [];

// The error with which the wrapped handler of `server` rejected last.
let rejection: unknown = null;

const wrapped = perfpatch.wrap(respondByPath);

const server = createServer((req, res) =>
{
	wrapped(req, res).catch((error: unknown) => { rejection = error; });
});

// The origin of `server`, such as http://127.0.0.1:38213, set when it listens.
let origin = '';

before(async () => { origin = await listen(server); });

after(() =>
{
	server.close();
	rmSync(directory, { recursive: true, force: true });
});

describe('the plans folder', () =>
{
	it('a plan a target lists without a file is logged once', () =>
	{
		const missing_line = 'gone.pxdl is missing or cannot be read, so the plan gone is reported as failed.';

		assert.equal(logged.filter((line) => line.endsWith(missing_line)).length, 1);
	});

	it('a bad config throws a TypeError at start', () =>
	{
		assert.throws(
			() => new NodeHttp({ plans: directory, targets: [{ plans: ['a'], path: ['x'] }] }),
			{ name: 'TypeError', message: 'The path pattern "x" of target 1 does not start with /.' }
		);
	});

	it('the old directory key throws', () =>
	{
		assert.throws(
			() => new NodeHttp({ directory, plans: directory, targets: [] } as unknown as INodeHttpConfig),
			{
				name: 'TypeError',
				message: 'The config has a key "directory" that is not one of plans, targets, hosts, declared, log, copies, dev and route.',
			}
		);
	});

	it('a route reader that is not a function throws', () =>
	{
		assert.throws(
			() => new NodeHttp({ plans: directory, targets: [], route: 1 as unknown as () => null }),
			{ name: 'TypeError', message: 'The route of the config is not a function.' }
		);
	});

	it('a folder that cannot be read throws an Error at start', () =>
	{
		const missing_folder = join(directory, 'none');

		assert.throws(
			() => new NodeHttp({ plans: missing_folder, targets: [] }),
			(thrown: unknown) => thrown instanceof Error && thrown.name === 'Error'
				&& thrown.message.startsWith('The plans folder ' + JSON.stringify(missing_folder) + ' cannot be read: ')
		);
	});
});


describe('a page in scope', () =>
{
	it('the plans of the targets that match are applied to a body written in three chunks, with the report and the headers', async () =>
	{
		const applied = await fetchPath('/');

		assert.equal(await applied.text(), rewritten, 'the plans of the targets that match are applied');
		assert.equal(getReport(applied), 'applied hero', 'the report is in the header');

		assert.equal(
			applied.headers.get('content-length'),
			String(Buffer.byteLength(rewritten)),
			'content-length is the byte length of the new body'
		);

		assert.deepEqual(
			[applied.headers.get('set-cookie'), applied.headers.get('x-late')],
			['sid=1', 'yes'],
			'a cookie set before the writes, and a header set after the first write, both arrive'
		);

		assert.equal(applied.headers.get('content-type'), 'text/html; charset=utf-8', 'the content type is not changed');
	});

	it('a body piped from a stream is rewritten too', async () =>
	{
		const piped = await fetchPath('/pipe');

		assert.deepEqual(
			[await piped.text(), getReport(piped)],
			[rewritten, 'applied hero']
		);
	});

	it('the headers passed to writeHead() as an array are sent, and the plan applies', async () =>
	{
		const array_head = await fetchPath('/array');

		assert.deepEqual(
			[array_head.headers.get('x-a'), getReport(array_head), (await array_head.text()).includes('<script>x()</script>')],
			['1', 'applied hero', true]
		);
	});

	it('a status message passed to writeHead() is sent', async () =>
	{
		const message = await fetchPath('/message');

		assert.deepEqual(
			[message.statusText, getReport(message)],
			['Fine', 'applied hero']
		);
	});

	it('a 404 is changed', async () => { assert.equal(getReport(await fetchPath('/products/missing')), 'applied hero'); });

	it('a cookie condition adds its plan', async () =>
	{
		assert.equal(getReport(await fetchPath('/products/x', { headers: { cookie: 'ab=b' } })), 'applied hero ab');
	});

	it('a plan whose file is missing is reported as failed', async () =>
	{
		assert.equal(getReport(await fetchPath('/gone')), 'unchanged, failed gone missing');
	});
});


describe('plans from the page and the route', () =>
{
	it('the route Express sets on the request is read when the headers go out', async () =>
	{
		const by_route = await fetchPath('/items/5');

		assert.deepEqual(
			[getReport(by_route), (await by_route.text()).includes('<script>item()</script>')],
			['applied hero item', true]
		);
	});

	it('an html target matches the class of the body', async () =>
	{
		const shop = await fetchPath('/shop');

		assert.deepEqual(
			[getReport(shop), (await shop.text()).includes('<script>shop()</script>')],
			['applied hero shop', true]
		);
	});

	it('the meta tag of the page declares a plan, and a declared name the config does not have is logged once', async () =>
	{
		assert.equal(getReport(await fetchPath('/declares')), 'applied hero item', 'the declared plan applies');

		await fetchPath('/declares');

		assert.deepEqual(
			logged.filter((line) => line.includes('nope')),
			['perfpatch: a page declares the plan nope, which the config does not have, so it is dropped.'],
			'the name is logged once'
		);
	});

	it('the Perfpatch-Plans header declares a plan, and is removed', async () =>
	{
		const by_header = await fetchPath('/header');

		assert.deepEqual(
			[getReport(by_header), by_header.headers.get('perfpatch-plans')],
			['applied hero item', null]
		);
	});
});


describe('what passes through', () =>
{
	it('a JSON response is untouched, without the header', async () =>
	{
		const json = await fetchPath('/json');

		assert.deepEqual(
			[await json.text(), getReport(json)],
			['{"a":1}', null]
		);
	});

	it('a compressed response passes with the reason, and the compression is logged once over two paths', async () =>
	{
		const gzip = await fetchPath('/gzip');

		assert.deepEqual(
			[getReport(gzip), await gzip.text()],
			['unchanged, encoded', page],
			'the response passes with the reason'
		);

		await fetchPath('/gzip-2');

		const compressed_lines = logged.filter((line) => line.includes('is compressed'));

		assert.deepEqual(
			[compressed_lines.length, compressed_lines[0]?.startsWith('perfpatch: GET /gzip is compressed')],
			[1, true],
			'the compression is logged once, for the first path'
		);
	});

	it('a redirect passes with the reason', async () =>
	{
		const redirect = await fetchPath('/redirect');

		assert.deepEqual(
			[redirect.status, redirect.headers.get('location'), getReport(redirect)],
			[301, '/', 'unchanged, status 301']
		);
	});

	it('a page outside every target is sent with the report, its body untouched', async () =>
	{
		const outside = await fetchPath('/other');

		assert.deepEqual(
			[getReport(outside), await outside.text()],
			['unchanged, no plan in scope', page]
		);
	});

	it('a HEAD is untouched', async () => { assert.equal(getReport(await fetchPath('/other', { method: 'HEAD' })), null); });

	it('a POST is untouched', async () =>
	{
		const post = await fetchPath('/other', { method: 'POST' });

		assert.deepEqual(
			[getReport(post), (await post.text()).length],
			[null, page.length]
		);
	});

	it('a response without a content type passes without the header', async () =>
	{
		const plain = await fetchPath('/plain');

		assert.deepEqual(
			[getReport(plain), await plain.text()],
			[null, 'text']
		);
	});

	it('a body over MAX_HTML_BYTES passes with the reason and the length the handler set', async () =>
	{
		const big = await fetchPath('/big');
		const big_body = await big.arrayBuffer();

		assert.deepEqual(
			[getReport(big), big.headers.get('content-length'), big_body.byteLength],
			['unchanged, too large', String(ResponseRewriter.MAX_HTML_BYTES + 1), ResponseRewriter.MAX_HTML_BYTES + 1]
		);
	});

	it('an empty page goes out empty, with the reason', async () =>
	{
		const empty = await fetchPath('/empty');

		assert.deepEqual(
			[await empty.text(), getReport(empty)],
			['', 'unchanged, no head']
		);
	});

	it('a handler that rejects after a write sends what it wrote, with the reason, and the rejection reaches the server', async () =>
	{
		rejection = null;

		const rejected = await fetchPath('/reject');

		assert.deepEqual(
			[await rejected.text(), getReport(rejected)],
			['<html>', 'unchanged, error'],
			'what the handler wrote, with the reason'
		);

		const rejection_message = rejection instanceof Error
			? rejection.message
			: null;

		assert.equal(rejection_message, 'boom', 'the rejection reaches the server');
	});

	it('a 500 page that the handler starts after its first write goes out without the writes before it', async () =>
	{
		const late_error = await fetchPath('/late-error');

		assert.deepEqual(
			[late_error.status, getReport(late_error), await late_error.text()],
			[500, 'unchanged, status 500', '<html><head></head><body>Internal Server Error</body></html>']
		);
	});
});


describe('what the handler does with the response', () =>
{
	it('a Content-Length set by the handler is replaced by the length of the new body', async () =>
	{
		const sized = await fetchPath('/length');

		assert.deepEqual(
			[sized.headers.get('content-length'), await sized.text()],
			[String(Buffer.byteLength(rewritten)), rewritten]
		);
	});

	it('with Transfer-Encoding set by the handler, the page goes out without Content-Length', async () =>
	{
		const chunked = await fetchPath('/chunked');

		assert.deepEqual(
			[chunked.headers.get('content-length'), getReport(chunked), await chunked.text()],
			[null, 'applied hero', rewritten]
		);
	});

	it('the callbacks of write() and end() are called, and a chunk with an encoding is read', async () =>
	{
		const response = await fetchPath('/callbacks');
		const body = await response.text();

		// The callback of end() runs when the response is flushed, in the loop of the server.
		await new Promise<void>((resolve) => { setImmediate(resolve); });

		assert.deepEqual(
			[body, callbacks],
			[rewritten, ['write', 'end']]
		);
	});

	it('flushHeaders() before the first write does not send the head of a page in scope', async () =>
	{
		const flushed = await fetchPath('/flush');

		assert.deepEqual(
			[flushed.headers.get('x-after-flush'), getReport(flushed), await flushed.text()],
			['yes', 'applied hero', rewritten]
		);
	});

	it('writeHead() with a header whose value is a list sends every value', async () =>
	{
		const with_cookies = await fetchPath('/cookies');

		assert.deepEqual(
			[with_cookies.headers.getSetCookie(), getReport(with_cookies)],
			[['a=1', 'b=2'], 'applied hero']
		);
	});

	it('a Perfpatch-Plans header set after the first write is removed, and does not declare a plan', async () =>
	{
		const late_header = await fetchPath('/late-header');

		assert.deepEqual(
			[late_header.headers.get('perfpatch-plans'), getReport(late_header)],
			[null, 'applied hero']
		);
	});
});


describe('the plans are read again with dev: true', () =>
{
	it('a saved document takes effect on the next request', async () =>
	{
		writeHero('code "y()"', 2);
		assert.equal((await (await fetchPath('/')).text()).includes('<script>y()</script>'), true);
	});

	it('a document that no longer compiles is reported as failed, and logged once over two requests', async () =>
	{
		writeHero('nonsense', 4);
		assert.equal(getReport(await fetchPath('/')), 'unchanged, failed hero invalid', 'the plan is reported as failed');

		await fetchPath('/');

		assert.equal(
			logged.filter((line) => line.endsWith('hero.pxdl line 1, column 1: nonsense is not a setting.')).length,
			1,
			'the error is logged once'
		);
	});

	it('a deleted document is reported as missing', async () =>
	{
		unlinkSync(hero_path);
		assert.equal(getReport(await fetchPath('/')), 'unchanged, failed hero missing');
	});

	it('a file written again applies again', async () =>
	{
		writeHero('code "z()"', 6);
		assert.equal((await (await fetchPath('/')).text()).includes('<script>z()</script>'), true);
	});
});


const inline_log: string[] = [];

const inline = new NodeHttp({
	plans: { hero: 'code "x()"' },
	targets: [{ path: '/', plans: ['hero'] }, { path: '/shop/*', html: 'body.shop', plans: ['hero'] }],
	declared: false,
	dev: true,
	log: (line) => { inline_log.push(line); },
});

const inline_server = createServer((req, res) => { void inline.wrap(respondByPath)(req, res); });

describe('documents in the config, and a page that passes without being buffered', () =>
{
	let inline_origin = '';

	before(async () => { inline_origin = await listen(inline_server); });
	after(() => { inline_server.close(); });

	it('documents in the config are compiled once and applied', async () =>
	{
		const applied = await fetch(inline_origin + '/');

		assert.deepEqual(
			[getReport(applied), (await applied.text()).includes('<script>x()</script>')],
			['applied hero', true]
		);
	});

	it('a page outside every target passes with the report when an html target fails on the path, and nothing is logged', async () =>
	{
		const outside = await fetch(inline_origin + '/other');

		assert.deepEqual(
			[getReport(outside), await outside.text()],
			['unchanged, no plan in scope', page],
			'the page passes with the report'
		);

		assert.deepEqual(inline_log, [], 'nothing was logged');
	});

	it('with declared false, the Perfpatch-Plans header is removed from a page that passes', async () =>
	{
		const declaring = await fetch(inline_origin + '/header');

		assert.deepEqual(
			[getReport(declaring), declaring.headers.get('perfpatch-plans')],
			['unchanged, no plan in scope', null]
		);
	});
});


const chain = perfpatch.createMiddleware();

const chained = createServer((req, res) =>
{
	chain(req, res, () => { void respondByPath(req, res); });
});

const failing_chained = createServer((req, res) =>
{
	// The route handler writes the start of a page and fails, and the error handler of the
	// framework sends its 500 page, because res.headersSent is false.
	chain(req, res, () =>
	{
		res.setHeader('content-type', 'text/html; charset=utf-8');
		res.write('<html><head></head><body><p>start');
		res.statusCode = 500;
		res.end('<html><head></head><body>Internal Server Error</body></html>');
	});
});

describe('createMiddleware()', () =>
{
	let chained_origin = '';
	let failing_origin = '';

	before(async () =>
	{
		chained_origin = await listen(chained);
		failing_origin = await listen(failing_chained);
	});

	after(() =>
	{
		chained.close();
		failing_chained.close();
	});

	it('a Connect-style chain rewrites the page', async () =>
	{
		// hero.pxdl contains code "z()" since the last test of the dev group.
		const response = await fetch(chained_origin + '/');

		assert.deepEqual(
			[getReport(response), (await response.text()).includes('<script>z()</script>')],
			['applied hero', true]
		);
	});

	it('a 500 page sent after the first write goes out without the writes before it', async () =>
	{
		const failed = await fetch(failing_origin + '/');

		assert.deepEqual(
			[failed.status, getReport(failed), await failed.text()],
			[500, 'unchanged, status 500', '<html><head></head><body>Internal Server Error</body></html>']
		);
	});
});


const route_log: string[] = [];
let route_throw_count = 0;

// An adapter whose route reader supplies the route, and one whose route reader throws.
const routed = new NodeHttp({
	plans: { item: 'code "item()"' },
	targets: [{ route: '/items/:id', plans: ['item'] }],
	declared: false,
	route: () => '/items/:id',
	log: (line) => { route_log.push(line); },
});

const throwing_route = new NodeHttp({
	plans: { hero: 'code "x()"' },
	targets: [{ path: '/', plans: ['hero'] }],
	declared: false,
	route: () => { throw new Error('boom ' + ++route_throw_count); },
	log: (line) => { route_log.push(line); },
});

const routed_server = createServer((req, res) => { void routed.wrap(respondByPath)(req, res); });
const throwing_route_server = createServer((req, res) => { void throwing_route.wrap(respondByPath)(req, res); });

describe('the route reader of the config', () =>
{
	let routed_origin = '';
	let throwing_origin = '';

	before(async () =>
	{
		routed_origin = await listen(routed_server);
		throwing_origin = await listen(throwing_route_server);
	});

	after(() =>
	{
		routed_server.close();
		throwing_route_server.close();
	});

	it('a route reader of the config supplies the route', async () =>
	{
		assert.equal(getReport(await fetch(routed_origin + '/anything')), 'applied item');
	});

	it('a route reader that throws is logged once, whatever its message, and leaves the route null', async () =>
	{
		assert.equal(getReport(await fetch(throwing_origin + '/')), 'applied hero', 'the path targets apply');

		await fetch(throwing_origin + '/');

		assert.deepEqual(route_log, ['perfpatch: the route reader of the config threw: boom 1'], 'the throw is logged once');
	});
});


const source = join(directory, 'public');
const output = join(directory, 'dist');

mkdirSync(join(source, 'js'), { recursive: true });
writeFileSync(join(source, 'js', 'app.js'), 'const debug = true;\n');
writeFileSync(join(source, 'js', 'big.js'), 'a'.repeat(100));

const copy_page = '<html><head></head><body><script src="/js/app.js"></script><script src="/js/big.js"></script></body></html>';

const with_copies = new NodeHttp({
	plans: { app: '[/js/app.js]\nreplace "debug = true" "debug = false"\n\n[/js/big.js]\nreplace "a" "b"' },
	targets: [{ path: '/', plans: ['app'] }],
	declared: false,
	copies: { source, output, max_bytes: 64 },
	log: () => {},
});

function writeCopyPage(_req: IncomingMessage, res: ServerResponse): void
{
	res.setHeader('Content-Type', 'text/html');
	res.end(copy_page);
}

const copies_server = createServer((req, res) => { void with_copies.wrap(writeCopyPage)(req, res); });
const copies_chain = with_copies.createMiddleware();

const copies_chained = createServer((req, res) =>
{
	copies_chain(req, res, () => { writeCopyPage(req, res); });
});

describe('the copies of resources', () =>
{
	let copies_origin = '';
	let copies_chained_origin = '';

	// The page with the copy, and the URL path and the hash of the copy of /js/app.js in it.
	let copies_page = '';
	let copy_url_path = '';
	let copy_hash = '';

	before(async () =>
	{
		copies_origin = await listen(copies_server);
		copies_chained_origin = await listen(copies_chained);
		copies_page = await (await fetch(copies_origin + '/')).text();

		const copy_match = /\/js\/app\.perfpatch-([0-9a-f]{16})\.js/.exec(copies_page);

		copy_url_path = copy_match?.[0] ?? '';
		copy_hash = copy_match?.[1] ?? '';
	});

	after(() =>
	{
		copies_server.close();
		copies_chained.close();
	});

	it('wrap() changes the URL of a tag to the copy, beside its original', () =>
	{
		assert.equal(copy_url_path !== '' && copies_page.includes('<script src="' + copy_url_path + '">'), true);
	});

	it('wrap() serves the copy with cache-control for a year, immutable', async () =>
	{
		const copy = await fetch(copies_origin + copy_url_path);

		assert.deepEqual(
			[copy.status, await copy.text(), copy.headers.get('cache-control')],
			[200, 'const debug = false;\n', 'public, max-age=31536000, immutable']
		);
	});

	it('the URL of a file over max_bytes is not changed', () => { assert.equal(copies_page.includes('<script src="/js/big.js">'), true); });

	it('copies.output contains the copy under its URL path after the first page that needs it', () =>
	{
		assert.equal(existsSync(join(output, copy_url_path)), true);
	});

	it('a copy path with .. gets no copy, and the redirect keeps the path as sent', async () =>
	{
		const climbing = await fetch(copies_origin + '/js/..%2F..%2Fapp.perfpatch-' + copy_hash + '.js', { redirect: 'manual' });

		assert.deepEqual(
			[climbing.status, climbing.headers.get('location')],
			[302, '/js/../../app.js']
		);
	});

	it('a copy path that starts with // gets no copy', async () =>
	{
		assert.equal((await fetch(copies_origin + '//x' + copy_url_path, { redirect: 'manual' })).status, 404);
	});

	it('createMiddleware() serves a copy too', async () =>
	{
		const chained_copy = await fetch(copies_chained_origin + copy_url_path);

		assert.deepEqual(
			[chained_copy.status, await chained_copy.text()],
			[200, 'const debug = false;\n']
		);
	});
});


async function respondByPath(req: IncomingMessage, res: ServerResponse): Promise<void>
{
	const path = (req.url ?? '/').split('?')[0] ?? '/';

	switch (path)
	{
		case '/':
		case '/products/x':
			res.setHeader('Content-Type', 'text/html; charset=utf-8');
			res.setHeader('Set-Cookie', 'sid=1');
			res.write(parts[0]);
			res.setHeader('X-Late', 'yes');
			res.write(parts[1]);
			res.end(parts[2]);
			return;

		case '/pipe':
			res.setHeader('Content-Type', 'text/html');
			Readable.from(parts).pipe(res);
			return;

		case '/array':
			res.writeHead(200, ['Content-Type', 'text/html', 'X-A', '1']);
			res.end(page);
			return;

		case '/message':
			res.writeHead(200, 'Fine', { 'Content-Type': 'text/html' });
			res.end(page);
			return;

		case '/json':
			res.setHeader('Content-Type', 'application/json');
			res.write('{"a"');
			res.end(':1}');
			return;

		case '/gzip':
		case '/gzip-2':
			res.setHeader('Content-Type', 'text/html');
			res.setHeader('Content-Encoding', 'gzip');
			res.end(gzipSync(page));
			return;

		case '/redirect':
			res.writeHead(301, { 'Content-Type': 'text/html', Location: '/' });
			res.end(page);
			return;

		case '/products/missing':
			res.writeHead(404, { 'Content-Type': 'text/html' });
			res.end(page);
			return;

		case '/big':
		{
			const total = ResponseRewriter.MAX_HTML_BYTES + 1;
			const chunk = Buffer.alloc(1024, 0x61);
			let sent = 0;

			res.setHeader('Content-Type', 'text/html');
			res.setHeader('Content-Length', String(total));

			while (sent < total)
			{
				const size = Math.min(1024, total - sent);

				res.write(chunk.subarray(0, size));
				sent += size;
			}

			res.end();
			return;
		}

		case '/reject':
			res.setHeader('Content-Type', 'text/html');
			res.write('<html>');
			throw new Error('boom');

		case '/late-error':
			res.setHeader('Content-Type', 'text/html');
			res.write('<html><head></head><body><p>start');
			res.writeHead(500, { 'Content-Type': 'text/html' });
			res.end('<html><head></head><body>Internal Server Error</body></html>');
			return;

		case '/plain':
			res.end('text');
			return;

		case '/empty':
			res.setHeader('Content-Type', 'text/html');
			res.end();
			return;

		case '/items/5':
			// What Express sets on the request once it reached the route.
			(req as unknown as { route: unknown }).route = { path: '/items/:id' };
			res.setHeader('Content-Type', 'text/html');
			res.end(page);
			return;

		case '/shop':
			res.setHeader('Content-Type', 'text/html');
			res.end(page.replace('<body>', '<body class="shop">'));
			return;

		case '/declares':
			res.setHeader('Content-Type', 'text/html');
			res.end(page.replace('<title>t</title>', '<title>t</title><meta name="perfpatch-plans" content="item nope">'));
			return;

		case '/header':
			res.setHeader('Content-Type', 'text/html');
			res.setHeader('Perfpatch-Plans', 'item');
			res.end(page);
			return;

		case '/length':
			res.setHeader('Content-Type', 'text/html');
			res.setHeader('Content-Length', String(Buffer.byteLength(page)));
			res.end(page);
			return;

		case '/chunked':
			res.setHeader('Content-Type', 'text/html');
			res.setHeader('Transfer-Encoding', 'chunked');
			res.end(page);
			return;

		case '/callbacks':
			res.setHeader('Content-Type', 'text/html');
			res.write(parts[0], 'utf8', () => { callbacks.push('write'); });
			res.end(Buffer.from(page.slice(40)), () => { callbacks.push('end'); });
			return;

		case '/flush':
			res.setHeader('Content-Type', 'text/html');
			res.flushHeaders();
			res.write(parts[0]);
			res.setHeader('X-After-Flush', 'yes');
			res.end(page.slice(40));
			return;

		case '/cookies':
			res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': ['a=1', 'b=2'] });
			res.end(page);
			return;

		case '/late-header':
			res.setHeader('Content-Type', 'text/html');
			res.write(parts[0]);
			res.setHeader('Perfpatch-Plans', 'item');
			res.end(page.slice(40));
			return;

		default:
			res.setHeader('Content-Type', 'text/html');
			res.end(page);
	}
}


async function fetchPath(path: string, init: RequestInit = {}): Promise<Response>
{
	return fetch(origin + path, { redirect: 'manual', ...init });
}


// Reads the report of a response: the value of its X-PerfPatch header.
function getReport(response: Response): string | null
{
	return response.headers.get('x-perfpatch');
}


// Starts `server` on a free port of 127.0.0.1, and returns its origin, such as
// http://127.0.0.1:38213.
async function listen(server: Server): Promise<string>
{
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

	return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}


// Writes `text` into hero.pxdl with an mtime `seconds` ahead of now. PlanFolder compares the size
// and the mtime of a file to find a change: the new document can have the size of the old one, and
// two writes close together can share an mtime.
function writeHero(text: string, seconds: number): void
{
	writeFileSync(hero_path, text);

	utimesSync(
		hero_path,
		new Date(),
		new Date(Date.now() + seconds * 1000)
	);
}
