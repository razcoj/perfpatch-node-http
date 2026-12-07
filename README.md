# @perfpatch/node-http

`@perfpatch/node-http` applies optimization plans written in [PXDL](https://pagegym.com/pxdl) to
the HTML that a Node `http` handler sends: `http.createServer()`, Express, Connect, Fastify, Koa, a
Next.js custom server, etc.


## Express middleware example

`server.js`

```js
import express from 'express';
import { NodeHttp } from '@perfpatch/node-http';

const perfpatch = new NodeHttp({
	hosts: ['example.com', 'www.example.com'],
	plans: 'plans',
	copies: { source: 'public' },
	targets: [
		{ path: '/', plans: ['home'] },
		{ route: '/products/:id', plans: ['product'] },
	],
});

const app = express();

app.use(perfpatch.createMiddleware());
```

- `plans/` contains one `.pxdl` file for each plan.
- `hosts` lists the hostnames of the site, so a resource section such as `[/js/app.js]` also matches
  `https://www.example.com/js/app.js`.
- `targets` allows you to specify what plans to apply to which pages.


## About

Home page: https://perfpatch.com
PXDL: https://pagegym.com/pxdl