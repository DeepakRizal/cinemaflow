import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface PairingState {
  token: string;
  allowedExtensionOrigins: string[];
  createdAt: number;
}

/**
 * Manages the local pairing token and allowed chrome-extension:// origins.
 * Ensures arbitrary websites cannot connect to or query the local server.
 */
export class PairingManager {
  private readonly statePath: string;
  private readonly tokenFilePath: string;
  private state: PairingState;

  constructor(dataDir: string, tokenFilePath: string, initialToken?: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.statePath = path.join(dataDir, 'pairing.json');
    this.tokenFilePath = tokenFilePath;
    this.state = this.loadOrInitialize(initialToken);
  }

  private loadOrInitialize(initialToken?: string): PairingState {
    if (!initialToken && fs.existsSync(this.statePath)) {
      try {
        const raw = fs.readFileSync(this.statePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<PairingState>;
        if (typeof parsed.token === 'string' && parsed.token.length >= 32) {
          const loaded: PairingState = {
            token: parsed.token,
            allowedExtensionOrigins: Array.isArray(parsed.allowedExtensionOrigins)
              ? parsed.allowedExtensionOrigins.filter((o): o is string => typeof o === 'string')
              : [],
            createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
          };
          this.writeTokenFile(loaded.token);
          return loaded;
        }
      } catch {
        // Corrupted pairing file: regenerate securely
      }
    }

    const fresh: PairingState = {
      token: initialToken || crypto.randomBytes(32).toString('hex'),
      allowedExtensionOrigins: [],
      createdAt: Date.now(),
    };
    this.persist(fresh);
    return fresh;
  }

  private persist(state: PairingState): void {
    fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    this.writeTokenFile(state.token);
  }

  private writeTokenFile(token: string): void {
    try {
      fs.writeFileSync(this.tokenFilePath, token + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Non-fatal if token file path is read-only in test environments
    }
  }

  public isPaired(): boolean {
    return this.state.allowedExtensionOrigins.length > 0;
  }

  public isAllowedExtensionOrigin(origin: string | undefined, allowTestOrigin = false): boolean {
    if (!origin) return false;
    if (allowTestOrigin && origin === 'http://cinemaflow.test') {
      return true;
    }
    if (!origin.startsWith('chrome-extension://')) {
      return false;
    }
    const extId = origin.slice('chrome-extension://'.length);
    if (!/^[a-p]{32}$/.test(extId)) {
      return false;
    }
    if (this.state.allowedExtensionOrigins.length === 0) {
      return true;
    }
    return this.state.allowedExtensionOrigins.includes(origin);
  }

  public registerExtensionOrigin(origin: string): { token: string } {
    if (!this.state.allowedExtensionOrigins.includes(origin)) {
      this.state.allowedExtensionOrigins.push(origin);
      this.persist(this.state);
    }
    return { token: this.state.token };
  }

  public verifyToken(candidate: string): boolean {
    if (!candidate || candidate.length !== this.state.token.length) {
      return false;
    }
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(this.state.token, 'utf8');
    return crypto.timingSafeEqual(a, b);
  }

  public rotateToken(): string {
    this.state.token = crypto.randomBytes(32).toString('hex');
    this.state.createdAt = Date.now();
    this.persist(this.state);
    return this.state.token;
  }

  public getTokenForLocalDisplay(): string {
    return this.state.token;
  }
}

