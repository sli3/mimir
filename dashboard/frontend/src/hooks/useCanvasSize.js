import { useEffect, useState } from 'react'

/** Measure CSS pixels and maintain a DPR-scaled backing bitmap without clearing unchanged sizes. */
export function useCanvasSize(canvasRef) {
  const [size, setSize] = useState({ width: 0, height: 0, dpr: 1, pixelWidth: 0, pixelHeight: 0 })

  useEffect(() => {
    const el = canvasRef.current
    if (!el) return

    /** Keep drawing coordinates in CSS pixels and bitmap dimensions in device pixels. */
    const measure = ({ width, height }) => {
      const w = Math.floor(width)
      const h = Math.floor(height)
      const dpr = window.devicePixelRatio || 1
      const pixelWidth = Math.round(w * dpr)
      const pixelHeight = Math.round(h * dpr)
      // Assigning either dimension clears the bitmap and resets its transform.
      if (el.width !== pixelWidth) el.width = pixelWidth
      if (el.height !== pixelHeight) el.height = pixelHeight
      setSize((previous) => (
        previous.width === w && previous.height === h && previous.dpr === dpr
          ? previous
          : { width: w, height: h, dpr, pixelWidth, pixelHeight }
      ))
    }

    let resolutionQuery
    /** Re-arm the resolution query after each DPR change, including monitor moves. */
    const watchResolution = () => {
      if (!window.matchMedia) return
      resolutionQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      resolutionQuery.addEventListener('change', handleResolutionChange)
    }
    /** Re-measure CSS geometry and the backing bitmap at the new DPR. */
    const handleResolutionChange = () => {
      resolutionQuery.removeEventListener('change', handleResolutionChange)
      measure(el.getBoundingClientRect())
      watchResolution()
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) measure(entry.contentRect)
    })

    observer.observe(el)
    watchResolution()

    return () => {
      observer.disconnect()
      resolutionQuery?.removeEventListener('change', handleResolutionChange)
    }
  }, [canvasRef])

  return size
}
