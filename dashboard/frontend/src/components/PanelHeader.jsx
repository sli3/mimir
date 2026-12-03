/** Render a sans card title with an optional domain colour and trailing children. */
export default function PanelHeader({ title, colour, children }) {
  return (
    <div className="gc-card-header">
      <span className="gc-card-title" style={colour ? { color: colour } : undefined}>
        {title}
      </span>
      {children}
    </div>
  )
}
