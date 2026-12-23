// Servidor SMTP de mentira, sem TLS, para testar o envio de e-mail (BE-146). Escreve na saída cada
// mensagem recebida, com o destinatário e quem se autenticou.
//   node smtp-mock.mjs [porta]
import { createServer } from 'node:net';

const server = createServer((socket) => {
  let buffer = '';
  let inData = false;
  let user = '';
  let to = '';
  const reply = (line) => socket.write(`${line}\r\n`);
  reply('220 mock');
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf(inData ? '\r\n.\r\n' : '\r\n');
      if (end < 0) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (inData ? 5 : 2));
      if (inData) {
        inData = false;
        console.log(`de ${user} para ${to}\n${line}`);
        reply('250 ok');
      } else if (/^EHLO/i.test(line)) reply('250-mock\r\n250 AUTH PLAIN');
      else if (/^AUTH PLAIN /i.test(line)) {
        user = Buffer.from(line.slice(11), 'base64').toString().split('\0').slice(1).join(':');
        reply('235 ok');
      } else if (/^STARTTLS/i.test(line)) reply('502 sem TLS');
      else if (/^RCPT TO:/i.test(line)) {
        to = line.slice(8);
        reply('250 ok');
      } else if (/^DATA/i.test(line)) {
        inData = true;
        reply('354 ok');
      } else if (/^QUIT/i.test(line)) socket.end('221 ok\r\n');
      else reply('250 ok');
    }
  });
});
server.listen(Number(process.argv[2] ?? 0), () => console.log(`porta ${server.address().port}`));
