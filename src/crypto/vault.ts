export interface Vault {
  seal(plain: string): Promise<string>
  unseal(sealed: string): Promise<string>
  kind: string
}

/** Used by the Worker (keys arrive as secrets) and by tests. */
export const plainVault: Vault = {
  kind: "plain",
  async seal(plain) {
    return `plain:${plain}`
  },
  async unseal(sealed) {
    return sealed.startsWith("plain:") ? sealed.slice(6) : sealed
  },
}
