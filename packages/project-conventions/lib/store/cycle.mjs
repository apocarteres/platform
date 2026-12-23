import { releaseTag, shipsResult, ticketId, withdrawn } from '../release/documents.mjs';
import { loadObligations, pendingObligations } from '../release/obligations.mjs';
import { commitSubject, createTag, headCommit, moveTag, tagCommit, tagMessage } from '../release/git.mjs';
import { inRolloutOrder } from '../release/rollout.mjs';
import { recordFullRun } from '../release/full-run.mjs';
import { accountState, compositionOf, localStanding, releaseCost, ships, storeStanding } from './gate.mjs';
import { e2eDeclaration, e2eStanding } from './e2e.mjs';
import { actionsOf, asDocument, manifestComposition, manifestMessage, manifestOf } from './shape.mjs';
import { previousTag } from './tags.mjs';

// REQ-STORE-012
function obligationRequest(obligation) {
  return {
    id: obligation.id,
    title: obligation.title,
    area: obligation.area ?? 'OPS',
    scope: obligation.ticket.scope,
    priority: obligation.ticket.priority,
    due: obligation.dueReleases,
    body: [
      '## Проблема', '', obligation.ticket.problem, '',
      '## Основание', '',
      `Обязательство ядра \`${obligation.id}\`, требование \`${obligation.requirement}\`, объявлено в версии ядра ${obligation.since}. Срок исполнения: ${obligation.dueReleases} выпуск(ов) потребителя.`, '',
      '## Требуется', '', ...obligation.ticket.required.map((item, index) => `${index + 1}. ${item}`), '',
      '## Критерии приёмки', '', ...obligation.ticket.acceptance.map((item) => `- ${item}`), '',
    ].join('\n'),
  };
}

// REQ-STORE-012
export async function settle(root, { client }) {
  const done = { taken: [] };
  if (!client.canWrite()) return done;
  const working = await client.working();
  const open = await client.openRelease();
  if (open.release === null || open.release.status !== 'draft') return done;
  const { obligations, isCore } = await loadObligations(root);
  const state = accountState(open);
  const documents = working.tickets.map(asDocument);
  const untaken = pendingObligations(obligations, state, isCore).filter(({ obligation }) => {
    const carried = documents.some((ticket) => ticket.metadata.get('obligation') === obligation.id
      && (ticket.metadata.get('release') === open.release.id || shipsResult(ticket)));
    return !carried || state.seen[obligation.id] === undefined;
  });
  if (untaken.length > 0) {
    await client.operate('takeObligations', { obligations: untaken.map(({ obligation }) => obligationRequest(obligation)) });
    done.taken = untaken.map(({ obligation }) => obligation.id);
  }
  return done;
}

const receiptOf = (receipt) => ({
  completedAt: receipt.completedAt, checks: receipt.checks, command: receipt.run.command, exitCode: receipt.run.exitCode,
});

const closeArguments = (manifest, tag) => ({
  commit: manifest.commit,
  tag,
  composition: manifest.composition.map((one) => one.id),
  actions: manifest.actions,
  receipt: manifest.receipt,
  ...(manifest.reason === undefined ? {} : { reason: manifest.reason }),
});

// REQ-STORE-011
async function replayed(root, { client, release, tag }) {
  const manifest = manifestOf(await tagMessage(root, tag));
  const tagged = await tagCommit(root, tag);
  if (manifest === null || manifest.release !== release.id || manifest.commit !== tagged) return null;
  if (manifest.commit === release.result?.commit) return null;
  const operation = manifest.reason === undefined ? 'closeRelease' : 'recloseRelease';
  await client.operate(operation, closeArguments(manifest, tag), `${operation}:${release.id}:${manifest.commit}`);
  return manifest;
}

// REQ-STORE-026
export async function freezeRelease(root, context) {
  const open = await context.client.openRelease();
  if (open.release === null) {
    return { frozen: false, problems: ['Открытого выпуска нет: откройте выпуск командой release open или на доске хранилища'] };
  }
  if (open.release.status !== 'draft') {
    return { frozen: false, problems: [`Замораживается выпуск в draft, а ${open.release.id} — ${open.release.status}`] };
  }
  await settle(root, context);
  // REQ-STORE-027
  const state = await storeStanding(root, { ...context, freezing: true });
  if (state.problems.length > 0) return { frozen: false, problems: state.problems };
  await context.client.operate('freezeRelease', {});
  return { frozen: true, id: open.release.id };
}

// REQ-RELEASE-001, REQ-RELEASE-046, REQ-STORE-010, REQ-STORE-011, REQ-STORE-026
export async function closeRelease(root, context, { reason = null } = {}) {
  const { config, client, scheme } = context;
  const retagging = reason !== null;
  const local = await localStanding(root, config);
  if (local.problems.length > 0) return { closed: false, problems: local.problems, reminders: [] };
  const { commit, receipt } = local;
  let open = await client.openRelease();
  if (open.release === null) {
    return { closed: false, problems: ['Открытого выпуска нет: откройте выпуск командой release open или на доске хранилища'], reminders: [] };
  }
  const id = open.release.id;
  const tag = releaseTag(id, scheme);
  let tagged = await tagCommit(root, tag);
  let continuing = false;
  if (open.release.status === 'closing') {
    const manifest = await replayed(root, { client, release: open.release, tag });
    if (manifest !== null) {
      // REQ-PUBLISHING-015
      const { isCore } = await loadObligations(root);
      const cost = await releaseCost(root, { scheme, tag, from: await previousTag(root, scheme, tag), isCore, at: manifest.commit });
      return { closed: true, replayed: true, id, tag, commit: manifest.commit, composition: manifest.composition.map((one) => one.id), reminders: [], cost };
    }
    // REQ-STORE-026
    continuing = !retagging && tagged === null;
    if (!continuing) {
      await client.operate('unfreezeRelease', { reason: 'Повтор команды закрытия: тега с манифестом этого закрытия нет' });
      open = await client.openRelease();
      tagged = await tagCommit(root, tag);
    }
  }
  if (retagging) {
    if (tagged === null || open.release.status !== 'in_progress') {
      return { closed: false, problems: [`Первый шаг закрытия ${id} ещё не выполнен: тега ${tag} нет.`
        + ' Выпуск закрывается командой release close, а перезакрывается только после неё'], reminders: [] };
    }
    if (tagged === commit) {
      return { closed: false, problems: [`Тег ${tag} уже на текущем коммите: переносить некуда.`
        + ' Правка, ради которой переносят тег, ещё не зафиксирована'], reminders: [] };
    }
  } else if (!continuing) {
    if (open.release.status !== 'draft') {
      return { closed: false, problems: [`Первый шаг закрытия ${id} уже выполнен (${open.release.status}):`
        + ' завершите выпуск командой release finish либо перенесите тег командой release reclose'], reminders: [] };
    }
    await settle(root, context);
  }

  if (!continuing) await client.operate('freezeRelease', {});
  let frozen = !continuing;
  const thaw = async (why) => {
    if (!frozen) return;
    frozen = false;
    await client.operate('unfreezeRelease', { reason: why });
  };
  try {
    const state = await storeStanding(root, { ...context, retagging });
    // REQ-STORE-026, REQ-STORE-027
    const e2e = await e2eStanding(root, config, state.release, commit);
    if (e2e.problem !== null) state.problems.push(e2e.problem);
    if (state.problems.length > 0) {
      await thaw('Проверки закрытия не пройдены');
      return { closed: false, problems: state.problems, reminders: state.reminders };
    }
    const composition = inRolloutOrder(state.composition.filter((ticket) => ships(ticket, state.merged)));
    const manifest = {
      release: id,
      commit,
      revision: state.working.revision,
      composition: manifestComposition(composition),
      actions: actionsOf(composition, state.release.actions ?? []),
      receipt: receiptOf(receipt),
      ...(e2e.from === null ? {} : { e2e: { commit, from: e2e.from } }),
      // REQ-STORE-028
      ...(state.release.e2eRequired === false ? { e2eRequired: false } : {}),
      ...(retagging ? { reason: reason.trim(), from: tagged } : {}),
    };
    try {
      // REQ-STORE-027
      if (e2e.from !== null) await client.operate('recordE2e', { commit, from: e2e.from });
      if (retagging) await moveTag(root, tag, commit, manifestMessage(manifest));
      else await createTag(root, tag, commit, manifestMessage(manifest));
    } catch (failure) {
      await thaw('Тег выпуска не поставлен');
      throw failure;
    }
    frozen = false;
    const operation = retagging ? 'recloseRelease' : 'closeRelease';
    try {
      await client.operate(operation, closeArguments(manifest, tag), `${operation}:${id}:${commit}`);
    } catch (failure) {
      failure.message = `Тег ${tag} поставлен, а запись в хранилище не дошла: ${failure.message}.`
        + ' Повторите команду — она доведёт запись по манифесту тега и второго тега не поставит';
      throw failure;
    }
    return {
      closed: true, id, tag, commit, from: tagged, composition: manifest.composition.map((one) => one.id), reminders: state.reminders,
      actions: manifest.actions, cost: state.cost,
    };
  } catch (failure) {
    try {
      await thaw('Команда закрытия прервана ошибкой');
    } catch {
      failure.message += '. Заморозку выпуска снять не удалось: повторите команду либо снимите её на доске хранилища';
    }
    throw failure;
  }
}

// REQ-RELEASE-049
const markCommand = (action, total) => `release mark ${action.ticket} --step ${action.step}`
  + `${total > 1 ? ` --item ${action.item}` : ''} --note "<чем подтверждено>"`;

// REQ-RELEASE-034, REQ-RELEASE-049, REQ-STORE-008, REQ-STORE-024
export async function finishability(root, { client, scheme }) {
  const open = await client.openRelease();
  if (open.release === null) {
    return { problems: ['Незавершённого выпуска нет: закройте выпуск командой release close'], release: null, open };
  }
  const release = open.release;
  const tag = releaseTag(release.id, scheme);
  const problems = [];
  if (release.status !== 'in_progress') {
    problems.push(`Первый шаг закрытия ${release.id} не выполнен (${release.status}): сначала release close`);
    return { problems, release, tag, open };
  }
  const working = await client.working();
  const composition = working.tickets.map(asDocument).filter((ticket) => ticket.metadata.get('release') === release.id);
  const actions = release.actions ?? [];
  for (const action of actions.filter((one) => !one.done)) {
    const own = actions.filter((other) => other.ticket === action.ticket && other.step === action.step);
    problems.push(`Действие «${action.step === 'before' ? 'До развёртывания' : 'После развёртывания'}» задачи ${action.ticket} не отмечено: ${action.text}.`
      + ` Отметьте его командой ${markCommand(action, own.length)}`);
  }
  return { problems, release, tag, open, composition };
}

// REQ-RELEASE-034, REQ-STORE-012
export async function finishRelease(root, context, { note }) {
  if (!note || !note.trim()) {
    return { finished: false, problems: ['Завершающий шаг записывается с указанием, чем он выполнен: ключ --note'] };
  }
  const state = await finishability(root, context);
  if (state.problems.length > 0) return { finished: false, problems: state.problems };
  const { obligations } = await loadObligations(root);
  const closedObligations = obligations
    .map((obligation) => ({
      id: obligation.id,
      ticket: state.composition.find((item) => item.metadata.get('obligation') === obligation.id && !withdrawn(item)),
    }))
    .filter((one) => one.ticket !== undefined)
    .map((one) => ({ id: one.id, ticket: ticketId(one.ticket) }));
  await context.client.operate('finishRelease', { note: note.trim(), closedObligations }, `finishRelease:${state.release.id}`);
  return { finished: true, id: state.release.id, tag: state.tag, commit: state.release.result?.commit ?? await headCommit(root), note: note.trim() };
}

// REQ-RELEASE-030, REQ-STORE-008
export async function openRelease(root, context, { version, tickets, task }) {
  const { client, scheme } = context;
  if (scheme === 'semver' && !version) {
    return { opened: false, problems: ['Схема semver: номер выпуска задаётся ключом --version X.Y.Z'] };
  }
  // REQ-STORE-028
  const e2e = task ? e2eDeclaration(context.config) : { required: true, reason: null, problems: [] };
  if (e2e.problems.length > 0) return { opened: false, problems: e2e.problems };
  const answer = await client.operate('openRelease', {
    ...(scheme === 'semver' ? { id: `RELEASE-${version.replaceAll('.', '-')}` } : {}),
    tickets,
    // REQ-STORE-026
    ...(task ? { task } : {}),
    ...(e2e.required ? {} : { e2eRequired: false, e2eReason: e2e.reason }),
  });
  const id = answer.release?.id ?? (await client.openRelease()).release?.id;
  const settled = await settle(root, context);
  return { opened: true, id, tag: releaseTag(id, scheme), named: tickets, taken: settled.taken, e2eReason: e2e.reason };
}

// REQ-RELEASE-041, REQ-STORE-008
export async function accountCommit(root, { client }, { sha, reason }) {
  const found = sha ? await commitSubject(root, sha) : null;
  if (found === null) {
    return { accounted: false, problems: [`Коммита ${sha ?? '(не указан)'} в репозитории нет: release account <хеш> --reason "<причина>"`] };
  }
  await client.operate('accountCommit', { sha: found.sha, subject: found.subject, reason: reason ?? '' });
  return { accounted: true, sha: found.sha.slice(0, 8) };
}

// REQ-DEPS-010, REQ-STORE-016
export async function declareFullRun(root, { client, scheme }) {
  const { isCore } = await loadObligations(root);
  if (!isCore) {
    return { declared: false, problems: ['Обязательство полного прогона объявляет само ядро: release full-run пишет запись его каталога, а в этом проекте каталога нет'] };
  }
  const open = await client.openRelease();
  if (open.release === null) {
    return { declared: false, problems: ['Открытого выпуска нет: обязательство полного прогона объявляется в открытом выпуске — откройте его командой release open или на доске хранилища'] };
  }
  const tag = releaseTag(open.release.id, scheme);
  return recordFullRun(root, { from: await previousTag(root, scheme, tag), version: tag.replace(/^v/, '') });
}

export { compositionOf };
