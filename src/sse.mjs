const clients = new Set();

export function addSseClient(res) {
  clients.add(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* closed */
    }
  }, 15000);
  const cleanup = () => {
    clearInterval(ping);
    clients.delete(res);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
  return cleanup;
}

export function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

export function sseClientCount() {
  return clients.size;
}
