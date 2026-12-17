# KeeCo Starweave

View the connection topology and add enterprises and devices in Starweave. Disabling Starweave stops both kinds of connections and preserves pairing records.

## Connect an enterprise

Choose **Add connection → Connect enterprise** and complete the authorization flow. Your membership and the enterprise’s permissions determine which models, agents and data you can use.

## Pairing

1. Create a pairing invitation on one device and hand it to the other.
2. The other device can preview where the invitation comes from before joining.
3. Both devices keep a record of the pairing, and either side can revoke it at any time.

## Connect devices across networks

To reach your home computer over mobile data, keep the computer awake with KeeCo running and open KeeCo on your phone. Authorize the same connection service on both devices. The service must be reachable from both networks.

1. On the computer, choose **Starweave → Show invite → Connect across networks**. The invitation expires after 10 minutes.
2. On the phone, open **Starweave → Add connection** and scan the QR code, paste a code from a message or import an invitation file. Send invitations only to the intended device.
3. Check that the numbers match on both devices. Approve the pairing on the computer and choose which resources to share.

Select **Always allow** on both devices to renew the connection on demand after a network change or restart. Resource permissions expire separately. Phones use an encrypted relay. Two computers can also try **Prefer a direct connection**.

For an existing local pairing, open **Starweave → Manage connections**, expand the device and choose **More actions → Remote connections**. Choose the same service and allow access on both devices in either order. Keep Starweave open on the phone while it retries.

Either device can stop remote connections. If you have left the local network or cannot reconnect, create a fresh invitation on the computer. Verify the device on the phone and select **Restore cross-network access**. The existing pairing and permissions stay unchanged.

## Resource and session access

After pairing, choose which resources, conversations and operations this device opens to the other. You can withdraw each permission at any time.

## Network and diagnostics

- View the connection state of this device and its paired devices.
- Choose which network the device connection listens on.
- Renew the device certificate so the connection stays trusted.
- Set up a relay when two devices cannot connect directly.

## Boundaries

Connections are encrypted and rely on device certificates. After a pairing is revoked or access withdrawn, the other device can no longer reach the resources involved.
