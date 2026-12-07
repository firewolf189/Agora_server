import { useEffect, useState } from 'react'

const MOBILE_QUERY = '(max-width: 700px)'

function currentMatch() {
  return typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_QUERY).matches
}

export function useIsMobile() {
  const [mobile, setMobile] = useState(currentMatch)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined
    const mql = window.matchMedia(MOBILE_QUERY)
    const onChange = (event) => setMobile(event.matches)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return mobile
}