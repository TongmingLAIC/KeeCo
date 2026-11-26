-- A queued message can take a position ahead of its input sequence: the user
-- sends it now (send_queued stops the running task and dispatches it next) or
-- moves it by hand (reorder_queued). NULL keeps the sequence order, so existing
-- queues dispatch exactly as before. Negative positions mark "sent now".
ALTER TABLE session_inputs ADD COLUMN queue_position INTEGER;

ALTER TABLE session_controls DROP CONSTRAINT session_controls_action_check;
ALTER TABLE session_controls ADD CONSTRAINT session_controls_action_check
  CHECK (action IN ('stop', 'continue', 'cancel_queued', 'edit_queued', 'steer_queued',
                    'send_queued', 'reorder_queued'));
