// vitest globalSetup：啟動假的 GitHub，把位址和 token 提供給測試（inject('githubApi')、inject('githubToken')）。
import type { TestProject } from 'vitest/node'
import { startFakeGitHub } from './fake-github'

declare module 'vitest' {
  export interface ProvidedContext {
    githubApi: string
    githubToken: string
  }
}

export default async function setup(project: TestProject) {
  const gh = await startFakeGitHub()
  project.provide('githubApi', gh.url)
  project.provide('githubToken', gh.token)
  return () => gh.close()
}
