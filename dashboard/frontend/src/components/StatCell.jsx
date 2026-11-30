/** Render a glass cockpit stat tile with a sans label and coloured numeric value. */
export default function StatCell({ label, value, colour }) {
  return (
    <div className="gc-stat-tile">
      <span className="gc-label">{label}</span>
      <span className="gc-stat-value num" style={{ color: colour }}>
        {value}
      </span>
    </div>
  )
}
