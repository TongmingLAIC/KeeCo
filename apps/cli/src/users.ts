import { createInterface } from 'node:readline';
import type { IdentityService, AccountIdentityService } from '@keeco/identity';

/**
 * Bootstrap user management against the configured database. Credentials live
 * only in PostgreSQL — never in YAML, logs or command output.
 */
export async function usersCommand(
  args: string[],
  service: IdentityService,
  accounts: AccountIdentityService
): Promise<void> {
  const [action, ...rest] = args;
  if (action === 'list') {
    const users = await service.listUsers();
    for (const user of users) {
      console.log(
        `${user.id}  ${user.email}  ${user.displayName}  ${user.status}  roles=${user.roles.join(',')}`
      );
    }
    if (users.length === 0) console.log('(no users)');
    return;
  }
  if (action === 'create') {
    const flags = parseFlags(rest);
    const email = flags.get('email');
    const name = flags.get('name');
    if (!email || !name) {
      throw new Error(
        'Usage: users create --email <email> --name <display name> [--password <password>] [--roles a,b]'
      );
    }
    const password = flags.get('password') ?? (await promptPassword());
    const roles = flags
      .get('roles')
      ?.split(',')
      .map((role) => role.trim())
      .filter(Boolean);
    const user = await service.createUser({
      email,
      displayName: name,
      password,
      ...(roles && roles.length > 0 ? { roles } : {})
    });
    console.log(`created ${user.id} (${user.email})`);
    return;
  }
  if (action === 'reset-password') {
    const flags = parseFlags(rest);
    const email = flags.get('email');
    if (!email) {
      throw new Error(
        'Usage: users reset-password --email <email> [--password <password>]  (operator recovery; revokes all sessions)'
      );
    }
    const password = flags.get('password') ?? (await promptPassword());
    if (!flags.has('password') && (await promptPassword('Confirm password: ')) !== password)
      throw new Error('密码不一致；未做任何更改。');
    const result = await accounts.resetPasswordByOperator(email, password);
    console.log(`password reset for ${email} (${result.accountId}); all sessions revoked`);
    return;
  }
  throw new Error(
    'Usage: users list | users create --email <email> --name <display name> | users reset-password --email <email>'
  );
}

function parseFlags(args: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new Error('参数无效；每个 --flag 都需要一个值。');
    }
    flags.set(key.slice(2), value);
  }
  return flags;
}

/** Read a password without echoing it to the terminal. */
function promptPassword(prompt = 'Password: '): Promise<string> {
  if (!process.stdin.isTTY) return Promise.reject(new Error('请打开交互终端以输入密码。'));
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const writable = rl as unknown as { _writeToOutput?: (chunk: string) => void };
    const original = writable._writeToOutput?.bind(rl);
    if (writable._writeToOutput && original) {
      writable._writeToOutput = (chunk: string) => {
        // Echo nothing for typed characters; keep the prompt itself visible.
        if (!chunk.startsWith(prompt)) return;
        original(chunk);
      };
    }
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      if (!answer) reject(new Error('密码不能为空。'));
      else resolve(answer);
    });
  });
}
