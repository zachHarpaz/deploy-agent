export interface StoredSecret {
  ref: string;
  envKey: string;
  value: string;
  source: string;
}

export class SecretStore {
  private readonly entries = new Map<string, StoredSecret>();

  put(envKey: string, value: string, source: string): string {
    const ref = `secret:${envKey}`;
    this.entries.set(ref, { ref, envKey, value, source });
    return ref;
  }

  get(ref: string): StoredSecret | undefined {
    return this.entries.get(ref);
  }

  has(ref: string): boolean {
    return this.entries.has(ref);
  }

  byEnvKey(envKey: string): StoredSecret | undefined {
    return this.entries.get(`secret:${envKey}`);
  }

  list(): StoredSecret[] {
    return Array.from(this.entries.values());
  }
}
