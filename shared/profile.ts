export const profile = {
  name: 'production',
  origin: 'https://thingweave.com',
  timeouts: { release: 3000, poll: 6000, default: 15000 },
}
export const resource = profile.origin + '/mcp'
export const redirectUri = profile.origin + '/oauth/studio-callback'
export const storageKey = (key: string) => profile.name === 'production' ? key : profile.name + '.' + key
