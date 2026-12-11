import { expect, type Page } from '@playwright/test'
import { chatLinkOf, composerOf, mainOf, sendButtonOf, sidebarOf } from '../fixtures.ts'

export const phoneWidth = 360

export const openChatOnPhone = async (page: Page, chatName: string) => {
  await chatLinkOf(page, chatName).tap()
  await expect(mainOf(page).getByRole('heading', { level: 1, name: chatName })).toBeVisible()
  await expect(sidebarOf(page)).toBeHidden()
}

export const backToChats = async (page: Page) => {
  await mainOf(page).getByRole('link', { name: 'All chats' }).tap()
  await expect(sidebarOf(page)).toBeVisible()
}

export const sendOnPhone = async (page: Page, text: string) => {
  await composerOf(page).fill(text)
  await sendButtonOf(page).tap()
}

export const pageWidthOf = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth)
