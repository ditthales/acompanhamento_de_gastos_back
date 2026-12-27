import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allowsRedirect, fetchClient, isClientId } from '../../src/modules/oauth/client.js';
import { isPublicAddress, publicLookup } from '../../src/lib/public-lookup.js';
import { downloadJson } from '../../src/modules/oauth/download.js';

describe('documento do cliente OAuth (BE-165)', () => {
  const ID = 'https://agente.example/oauth/cliente.json';
  const doc = {
    client_id: ID,
    client_name: 'Agente',
    redirect_uris: ['https://agente.example/volta'],
    token_endpoint_auth_method: 'none',
  };
  const load = (body: unknown, id = ID) => fetchClient(id, () => Promise.resolve(body));

  it('client_id é uma URL https normalizada, com caminho', () => {
    expect(isClientId(ID)).toBe(true);
    for (const bad of [
      'http://agente.example/cliente',
      'https://agente.example',
      'https://agente.example/',
      'https://agente.example:8443/cliente',
      'https://agente.example:443/cliente',
      'https://u:p@agente.example/cliente',
      'https://agente.example/a/../cliente',
      'https://agente.example/cliente#x',
      'https://agente.example/cliente#',
      'https://AGENTE.example/cliente',
      'cliente',
      'javascript:alert(1)',
    ]) {
      expect(isClientId(bad), bad).toBe(false);
    }
  });

  it('lê nome e voltas; sem nome, o domínio; caracteres invisíveis saem do nome', async () => {
    expect(await load(doc)).toEqual({
      id: ID,
      name: 'Agente',
      redirectUris: ['https://agente.example/volta'],
    });
    expect((await load({ ...doc, client_name: undefined })).name).toBe('agente.example');
    expect((await load({ ...doc, client_name: ' Tudo\u202e\n\u200b Acertado ' })).name).toBe(
      'Tudo Acertado',
    );
    expect((await load({ ...doc, client_name: 'x'.repeat(500) })).name).toHaveLength(60);
  });

  it('recusa documento de outro client_id, sem volta ou de cliente com segredo', async () => {
    await expect(load({ ...doc, client_id: `${ID}2` })).rejects.toThrow();
    await expect(load({ ...doc, redirect_uris: [] })).rejects.toThrow();
    await expect(
      load({ ...doc, token_endpoint_auth_method: 'client_secret_post' }),
    ).rejects.toThrow();
    await expect(load('texto')).rejects.toThrow();
  });

  it('a volta é igual à registrada; só na própria máquina a porta muda', () => {
    const client = (...redirectUris: string[]) => ({ id: ID, name: 'x', redirectUris });
    const web = client('https://agente.example/volta');
    expect(allowsRedirect(web, 'https://agente.example/volta')).toBe(true);
    for (const bad of [
      'https://agente.example/volta/',
      'https://agente.example/volt',
      'https://agente.example/volta?x=1',
      'https://agente.example:444/volta',
      'https://agente.example.mau.example/volta',
      'http://agente.example/volta',
    ]) {
      expect(allowsRedirect(web, bad), bad).toBe(false);
    }

    const terminal = client('http://localhost/callback', 'http://127.0.0.1/callback');
    expect(allowsRedirect(terminal, 'http://localhost:51234/callback')).toBe(true);
    expect(allowsRedirect(terminal, 'http://127.0.0.1:51234/callback')).toBe(true);
    expect(allowsRedirect(terminal, 'http://localhost:51234/outro')).toBe(false);
    expect(allowsRedirect(terminal, 'http://localhost.mau.example:1/callback')).toBe(false);

    // Nem registrada vale: não é https nem a própria máquina.
    for (const scheme of ['javascript:alert(1)', 'http://agente.example/v', 'data:text/html,x']) {
      expect(allowsRedirect(client(scheme), scheme), scheme).toBe(false);
    }
  });
});

describe('download sem alcançar a rede interna (BE-165)', () => {
  it('endereços internos, reservados e IPv6 que embute IPv4 não são públicos', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      'nao-e-ip',
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '160.79.104.10', '2606:4700::1111']) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  it('recusa localhost, IP na URL e http, sem conectar', async () => {
    await expect(downloadJson(new URL('https://localhost/x'))).rejects.toThrow('não público');
    for (const url of ['https://127.0.0.1/x', 'https://[::1]/x', 'https://8.8.8.8/x']) {
      await expect(downloadJson(new URL(url)), url).rejects.toThrow('só https');
    }
    await expect(downloadJson(new URL('http://agente.example/x'))).rejects.toThrow('só https');
    await new Promise<void>((resolve) => {
      publicLookup('localhost', { all: true }, (err) => {
        expect(err?.message).toBe('endereço não público');
        resolve();
      });
    });
  });

  describe('com um servidor de verdade', () => {
    let dir: string;
    let ca: string;
    let server: Server;
    const seen: string[] = [];

    beforeAll(async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'oauth-'));
      const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
      execFileSync(
        'openssl',
        [
          ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
          ...['-subj', '/CN=agente.example', '-addext', 'subjectAltName=DNS:agente.example'],
          ...['-keyout', key, '-out', cert],
        ],
        { stdio: 'ignore' },
      );
      ca = readFileSync(cert, 'utf8');
      server = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
        seen.push(req.url!);
        if (req.url === '/ok') return res.end('{"ok":true}');
        if (req.url === '/grande') return res.end(JSON.stringify('x'.repeat(65 * 1024)));
        if (req.url === '/volta') return res.writeHead(302, { location: '/ok' }).end();
        res.writeHead(404).end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterAll(() => {
      server.close();
      rmSync(dir, { recursive: true });
    });

    const get = (pathname: string) => {
      const { port } = server.address() as AddressInfo;
      const lookup: LookupFunction = (_host, options, callback) =>
        options.all
          ? callback(null, [{ address: '127.0.0.1', family: 4 }])
          : callback(null, '127.0.0.1', 4);
      return downloadJson(new URL(`https://agente.example:${port}${pathname}`), { lookup, ca });
    };

    it('lê o JSON, com limite de tamanho', async () => {
      expect(await get('/ok')).toEqual({ ok: true });
      await expect(get('/grande')).rejects.toThrow('grande demais');
      await expect(get('/nada')).rejects.toThrow('respondeu 404');
    });

    it('não segue redirecionamento', async () => {
      seen.length = 0;
      await expect(get('/volta')).rejects.toThrow('respondeu 302');
      expect(seen).toEqual(['/volta']);
    });
  });
});
