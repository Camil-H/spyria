import { IconButton, TooltipProvider } from '@spyria/ui'
import { Moon, Sun, SunMoon } from 'lucide-react'
import { useState } from 'react'
import { nextColorModeOf } from '../domain/color-mode.ts'
import { rememberColorMode, storedColorMode } from './color-mode.ts'

const colorModeLabels = { light: 'Light', dark: 'Dark', system: 'System' } as const
const colorModeIcons = { light: Sun, dark: Moon, system: SunMoon } as const

export const ColorModeToggle = () => {
  const [colorMode, setColorMode] = useState(storedColorMode)
  return (
    <TooltipProvider delayDuration={300}>
      <IconButton
        label={`Appearance: ${colorModeLabels[colorMode]}`}
        icon={colorModeIcons[colorMode]}
        onClick={() => {
          const nextColorMode = nextColorModeOf(colorMode)
          rememberColorMode(nextColorMode)
          setColorMode(nextColorMode)
        }}
      />
    </TooltipProvider>
  )
}
