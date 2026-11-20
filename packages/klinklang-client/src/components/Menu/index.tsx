import type React from 'react'
import { NavLink } from 'react-router'
import { cn } from '../../lib/utils'

const menus = [
  {
    title: 'Term Replacer',
    link: '/pages/replace'
  },
  {
    title: 'Workflows',
    link: '/pages/workflows'
  }
]

export interface KlinklangMenuProps {
  horizontal?: boolean
  onNavigate?: () => void
}

export const KlinklangMenu: React.FC<KlinklangMenuProps> = ({ onNavigate, horizontal = false }) => (
  <nav aria-label='Main navigation' className={horizontal ? 'flex items-center gap-1' : 'flex flex-col gap-1'}>
    {menus.map((menu) => (
      <NavLink
        key={menu.title}
        to={menu.link}
        onClick={() => onNavigate?.()}
        className={({ isActive }) =>
          cn(
            'rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-muted',
            isActive ? 'bg-primary/10 text-primary' : 'text-muted-foreground'
          )}
      >
        {menu.title}
      </NavLink>
    ))}
  </nav>
)
