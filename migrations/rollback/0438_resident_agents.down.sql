DROP TRIGGER resident_run_background ON agent_runs;
DROP TRIGGER resident_session_background ON session_inputs;
DROP FUNCTION fence_resident_background();
DROP TRIGGER resident_session_project ON project_sessions;
DROP TRIGGER resident_session_membership ON session_memberships;
DROP TRIGGER resident_session_lifecycle ON sessions;
DROP FUNCTION protect_resident_session();
DROP TABLE resident_agents;
DROP INDEX agent_runs_installation_activity;
