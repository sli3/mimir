import { SocketContext, useSocketConnection } from '../hooks/useSocket.js'

/**
 * Own the one shared, receive-only SocketIO connection for the whole app and
 * provide its live state to every `useSocket` caller below it, so switching
 * pages keeps the connection and the lists it has gathered.
 *
 * @param {Object} props
 * @param {boolean} props.controlsFocus - True only while the dashboard is
 *   shown: the connection then sends `set_focus_frequency` on connect and
 *   adopts focus from stats. Read-only pages pass false.
 * @param {React.ReactNode} props.children - The page tree.
 */
export default function SocketProvider({ controlsFocus, children }) {
  const value = useSocketConnection({ skipInitialRetune: !controlsFocus })
  return <SocketContext.Provider value={value}>{children}</SocketContext.Provider>
}
