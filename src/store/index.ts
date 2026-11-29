import { configureStore } from '@reduxjs/toolkit';
import connection from './connectionSlice';
import transfer from './transferSlice';
import history from './historySlice'; // session-only transfer history (in-memory, NOT persisted)
import dev from './devSlice'; // auxiliary projections (identity / pinned peer / fingerprints / log)
import invite from './inviteSlice'; // the two waits of the home screen: the invite and the 4-digit room

/**
 * The store holds ONLY serializable projections of session state.
 * Live objects (RTCPeerConnection, RTCDataChannel, WebSocket, CryptoKey) must
 * never be placed here — they live in the SessionController (core). Because of
 * that, RTK's default serializability check stays ON.
 */
export const store = configureStore({
  reducer: { connection, transfer, history, dev, invite },
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
