const listen = (server, port) => new Promise((resolve, reject) => {
  const cleanup = () => {
    server.removeListener('listening', onListening);
    server.removeListener('error', onError);
  };
  const onListening = () => {
    cleanup();
    resolve(server.address().port);
  };
  const onError = error => {
    cleanup();
    reject(error);
  };

  server.once('listening', onListening);
  server.once('error', onError);
  server.listen(port);
});

const listenWithPortFallback = async (server, startPort, allowFallback) => {
  if (!Number.isInteger(startPort) || startPort < 0 || startPort > 65535) {
    throw new RangeError(`Invalid port: ${startPort}`);
  }

  for (let port = startPort; port <= 65535; port++) {
    try {
      return await listen(server, port);
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || !allowFallback || port === 65535) {
        throw error;
      }
    }
  }
};

module.exports = { listenWithPortFallback };
