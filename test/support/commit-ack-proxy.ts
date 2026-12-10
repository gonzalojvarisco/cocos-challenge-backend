import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/*
 * A test-only TCP proxy between the application and PostgreSQL that loses the
 * confirmation of one COMMIT (order-submission plan, section 10; V8). It frames
 * the PostgreSQL protocol (v3) in both directions; the connection is local and
 * without SSL, so every byte is visible.
 *
 * - Client to server: the first message is untyped (int32 length, payload);
 *   every later one is typed (1-byte type, int32 length, payload).
 * - Server to client: every message is typed. `BackendKeyData` ('K') gives the
 *   backend pid of the connection.
 *
 * Once armed for a backend pid, it forwards the simple query `COMMIT` of that
 * connection to the server and then withholds what the server answers. When it
 * has observed the server's successful confirmation, `CommandComplete` ('C')
 * with the tag `COMMIT` followed by `ReadyForQuery` ('Z'), it discards those
 * bytes and closes both sockets. The server has committed; the client sees a
 * disconnection while waiting for its COMMIT. Every other connection, and that
 * one until its COMMIT, is forwarded unchanged.
 */

/** What the server answered to the withheld COMMIT. */
export interface CommitObservation {
  /** The `CommandComplete` tag: `COMMIT` when the server committed. */
  readonly tag: string;
  /** The transaction status of `ReadyForQuery`: `I` (idle) after a commit. */
  readonly transactionStatus: string;
  /** The types of every withheld message, in order. */
  readonly withheld: readonly string[];
}

interface Arming {
  readonly pid: number;
  resolve(observation: CommitObservation): void;
  reject(error: Error): void;
}

/** Splits a byte stream into complete messages; the first may be untyped. */
class Framer {
  #buffer = Buffer.alloc(0);
  #untypedFirst: boolean;

  constructor(untypedFirst: boolean) {
    this.#untypedFirst = untypedFirst;
  }

  /** The complete messages now available, each as its raw bytes and its type. */
  push(chunk: Buffer): { type: string; bytes: Buffer }[] {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const messages: { type: string; bytes: Buffer }[] = [];
    for (;;) {
      if (this.#untypedFirst) {
        if (this.#buffer.length < 4) break;
        const length = this.#buffer.readInt32BE(0);
        if (this.#buffer.length < length) break;
        messages.push({ type: '', bytes: this.#buffer.subarray(0, length) });
        this.#buffer = this.#buffer.subarray(length);
        this.#untypedFirst = false;
        continue;
      }
      if (this.#buffer.length < 5) break;
      const length = this.#buffer.readInt32BE(1);
      if (this.#buffer.length < 1 + length) break;
      messages.push({
        type: String.fromCharCode(this.#buffer[0] ?? 0),
        bytes: this.#buffer.subarray(0, 1 + length),
      });
      this.#buffer = this.#buffer.subarray(1 + length);
    }
    return messages;
  }
}

export class CommitAckProxy {
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  #arming: Arming | undefined;

  private constructor(server: Server) {
    this.#server = server;
  }

  /** Starts listening on 127.0.0.1, forwarding to `target`. */
  static async start(target: { host: string; port: number }): Promise<CommitAckProxy> {
    // The callback runs only on a connection, after `proxy` is initialized.
    const server = createServer((client) => {
      proxy.handle(client, target);
    });
    const proxy = new CommitAckProxy(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    return proxy;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  /** `databaseUrl` with its host and port replaced by the proxy's. */
  url(databaseUrl: string): string {
    const proxied = new URL(databaseUrl);
    proxied.hostname = '127.0.0.1';
    proxied.port = String(this.port);
    return proxied.toString();
  }

  /**
   * Arms the proxy for the connection of backend `pid`: its next COMMIT's
   * confirmation is withheld and both sockets are closed. Resolves with what
   * the server answered; rejects if the connection closes before that.
   */
  arm(pid: number): Promise<CommitObservation> {
    if (this.#arming !== undefined) throw new Error('the proxy is already armed');
    return new Promise<CommitObservation>((resolve, reject) => {
      this.#arming = { pid, resolve, reject };
    });
  }

  async close(): Promise<void> {
    this.#arming?.reject(new Error('the proxy closed'));
    this.#arming = undefined;
    for (const socket of this.#sockets) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  private handle(client: Socket, target: { host: string; port: number }): void {
    const server = connect(target.port, target.host);
    this.#sockets.add(client);
    this.#sockets.add(server);
    const fromClient = new Framer(true);
    const fromServer = new Framer(false);
    let pid: number | undefined;
    /** Set once the armed connection sent its COMMIT: the server's answers are withheld. */
    let withheld: string[] | undefined;
    let tag: string | undefined;
    let done = false;

    const closeBoth = (): void => {
      client.destroy();
      server.destroy();
      this.#sockets.delete(client);
      this.#sockets.delete(server);
    };
    const armedHere = (): Arming | undefined =>
      this.#arming !== undefined && this.#arming.pid === pid ? this.#arming : undefined;

    client.on('data', (chunk: Buffer) => {
      for (const message of fromClient.push(chunk)) {
        if (
          message.type === '' &&
          message.bytes.length === 8 &&
          message.bytes.readInt32BE(4) === 80877103
        ) {
          // SSLRequest: this proxy supports only plain connections.
          closeBoth();
          return;
        }
        if (message.type === 'Q' && armedHere() !== undefined && withheld === undefined) {
          const text = message.bytes.subarray(5, message.bytes.length - 1).toString('utf8');
          if (text.trim().toUpperCase() === 'COMMIT') withheld = [];
        }
        server.write(message.bytes);
      }
    });

    server.on('data', (chunk: Buffer) => {
      for (const message of fromServer.push(chunk)) {
        if (message.type === 'K') pid = message.bytes.readInt32BE(5);
        if (withheld === undefined) {
          client.write(message.bytes);
          continue;
        }
        withheld.push(message.type);
        if (message.type === 'C') {
          tag = message.bytes.subarray(5, message.bytes.length - 1).toString('utf8');
        }
        if (message.type === 'Z' && !done) {
          done = true;
          const arming = armedHere();
          this.#arming = undefined;
          closeBoth();
          arming?.resolve({
            tag: tag ?? '',
            transactionStatus: String.fromCharCode(message.bytes[5] ?? 0),
            withheld,
          });
          return;
        }
      }
    });

    const onClose = (): void => {
      const arming = armedHere();
      if (arming !== undefined && !done) {
        this.#arming = undefined;
        arming.reject(new Error('the armed connection closed before the COMMIT confirmation'));
      }
      closeBoth();
    };
    client.on('close', onClose);
    server.on('close', onClose);
    client.on('error', () => undefined);
    server.on('error', () => undefined);
  }
}
