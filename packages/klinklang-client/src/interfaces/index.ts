export interface User {
  id: string
  wikiId: string
  name: string
  groups: string[]
  fediAccounts: FediAccount[]
}

export interface FediAccount {
  id: string
  subject: string
}
