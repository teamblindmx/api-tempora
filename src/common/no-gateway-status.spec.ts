import { createServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { noGatewayStatus } from './no-gateway-status.js';

function app() {
  const a = express();
  a.use(noGatewayStatus);
  a.get('/express/:status', (req, res) => {
    res.status(Number(req.params.status)).json({ code: 'X' });
  });
  // Como escribe Better Auth (toNodeHandler): writeHead con cabeceras.
  a.get('/node/:status', (req, res) => {
    res.writeHead(Number(req.params.status), { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'AXEDA_DELIVERY_FAILED' }));
  });
  return createServer(a);
}

describe('Sin 502 ni 504 hacia el cliente (Cloudflare los taparía)', () => {
  it.each([502, 504])('%i pasa a 503 con el mismo cuerpo', async (status) => {
    const viaExpress = await request(app()).get(`/express/${status}`);
    expect(viaExpress.status).toBe(503);
    expect(viaExpress.body).toEqual({ code: 'X' });
    const viaNode = await request(app()).get(`/node/${status}`);
    expect(viaNode.status).toBe(503);
    expect(viaNode.body).toEqual({ code: 'AXEDA_DELIVERY_FAILED' });
  });

  it('no toca los demás', async () => {
    expect((await request(app()).get('/express/422')).status).toBe(422);
    expect((await request(app()).get('/node/500')).status).toBe(500);
    expect((await request(app()).get('/node/200')).status).toBe(200);
  });
});
