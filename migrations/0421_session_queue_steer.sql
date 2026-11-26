ALTER TABLE session_controls DROP CONSTRAINT session_controls_action_check;
ALTER TABLE session_controls ADD CONSTRAINT session_controls_action_check
  CHECK (action IN ('stop', 'continue', 'cancel_queued', 'edit_queued', 'steer_queued'));
