import 'package:flutter/material.dart';

const paper = Color(0xfff6f6f2);
const ink = Color(0xff1b1c1a);
const soft = Color(0xffebebe6);
const muted = Color(0xff747870);
const red = Color(0xffd9342b);

/// A draft only. A production adapter must validate and apply grants separately.
class DirectoryDraft extends ChangeNotifier {
  DirectoryDraft(Iterable<String> initial) : _paths = List.of(initial);
  final List<String> _paths;
  List<String> get paths => List.unmodifiable(_paths);
  String? validate(String value, {int? index}) {
    final path = value.trim();
    if (!(path.startsWith('/') || path.startsWith('~/'))) {
      return '请输入绝对路径，例如 ~/Desktop';
    }
    if (path == '/' ||
        path == '~/' ||
        path.contains('\n') ||
        path.split('/').contains('..')) {
      return '请选择具体的文件夹';
    }
    final normalized = path.replaceFirst(RegExp(r'/+$'), '');
    if (_paths.asMap().entries.any(
      (e) =>
          e.key != index &&
          e.value.replaceFirst(RegExp(r'/+$'), '') == normalized,
    )) {
      return '该文件夹已添加';
    }
    return null;
  }

  void put(String path, {int? index}) {
    final normalized = path.trim().replaceFirst(RegExp(r'/+$'), '');
    if (validate(normalized, index: index) != null) return;
    if (index == null) {
      _paths.add(normalized);
    } else {
      _paths[index] = normalized;
    }
    notifyListeners();
  }

  void reset(Iterable<String> values) {
    _paths
      ..clear()
      ..addAll(values);
    notifyListeners();
  }

  void remove(int index) {
    _paths.removeAt(index);
    notifyListeners();
  }
}

class DirectoryPanel extends StatelessWidget {
  const DirectoryPanel({
    super.key,
    required this.draft,
    this.embedded = false,
    this.requestOnly = false,
  });
  final DirectoryDraft draft;
  final bool embedded;
  final bool requestOnly;

  String folderName(String path) =>
      path.split('/').last == 'Desktop' ? '桌面' : path.split('/').last;

  Future<void> edit(BuildContext context, {int? index}) async {
    final field = TextEditingController(
      text: index == null ? '' : draft.paths[index],
    );
    String? error;
    final value = await showDialog<String>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setState) => AlertDialog(
          backgroundColor: paper,
          title: Text(
            index == null ? '添加工作目录' : '编辑工作目录',
            style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w700),
          ),
          content: SizedBox(
            width: 260,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                TextField(
                  key: const ValueKey('directory-path-input'),
                  controller: field,
                  autofocus: true,
                  autocorrect: false,
                  decoration: InputDecoration(
                    hintText: '~/Documents/Projects',
                    labelText: '文件夹路径',
                    errorText: error,
                    border: const OutlineInputBorder(),
                  ),
                  onChanged: (_) {
                    if (error != null) setState(() => error = null);
                  },
                ),
                const SizedBox(height: 10),
                const Text(
                  '仅允许访问你选择的目录及其子目录。',
                  style: TextStyle(fontSize: 12, color: muted),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                final problem = draft.validate(field.text, index: index);
                if (problem != null) {
                  setState(() => error = problem);
                } else {
                  Navigator.pop(ctx, field.text);
                }
              },
              child: Text(index == null ? '添加' : '保存'),
            ),
          ],
        ),
      ),
    );
    // The dialog may still be animating on return; dispose at the next frame.
    WidgetsBinding.instance.addPostFrameCallback((_) => field.dispose());
    if (value != null) draft.put(value, index: index);
  }

  Future<void> remove(BuildContext context, int index) async {
    final path = draft.paths[index];
    final accepted = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: paper,
        title: const Text(
          '移除工作目录？',
          style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700),
        ),
        content: Text(
          requestOnly
              ? '$path\n\n移除申请项，不会改变已生效授权或删除文件。'
              : '$path\n\n移除访问范围，不会删除本地文件。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: TextButton.styleFrom(foregroundColor: red),
            child: const Text('移除'),
          ),
        ],
      ),
    );
    if (accepted == true && draft.paths.contains(path)) {
      draft.remove(draft.paths.indexOf(path));
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: draft,
    builder: (context, _) {
      final content = Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  requestOnly
                      ? '申请的工作目录'
                      : embedded
                      ? '授权工作目录'
                      : '可访问的文件夹',
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              Text(
                '${draft.paths.length} 个',
                style: const TextStyle(color: muted, fontSize: 12),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (draft.paths.isEmpty)
            Container(
              padding: const EdgeInsets.all(18),
              decoration: BoxDecoration(
                color: soft,
                borderRadius: BorderRadius.circular(14),
              ),
              child: const Column(
                children: [
                  Icon(Icons.folder_off_outlined, color: muted, size: 25),
                  SizedBox(height: 7),
                  Text(
                    '尚未选择目录',
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                  ),
                  SizedBox(height: 4),
                  Text(
                    '使用下方按钮添加目录',
                    style: TextStyle(fontSize: 12, color: muted),
                  ),
                ],
              ),
            )
          else
            Material(
              color: soft,
              borderRadius: BorderRadius.circular(14),
              clipBehavior: Clip.antiAlias,
              child: Column(
                children: [
                  for (var i = 0; i < draft.paths.length; i++) ...[
                    if (i > 0)
                      const Divider(
                        height: 1,
                        indent: 47,
                        endIndent: 12,
                        color: Color(0xffdcded7),
                      ),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(12, 7, 4, 7),
                      child: Row(
                        children: [
                          const Icon(
                            Icons.folder_outlined,
                            size: 22,
                            color: ink,
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  folderName(draft.paths[i]),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 14,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 3),
                                Tooltip(
                                  message: draft.paths[i],
                                  child: Text(
                                    draft.paths[i],
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      fontSize: 11,
                                      color: muted,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                          PopupMenuButton<String>(
                            key: ValueKey('directory-menu-$i'),
                            tooltip: '管理目录',
                            icon: const Icon(Icons.more_horiz, size: 22),
                            onSelected: (action) {
                              if (action == 'edit') {
                                edit(context, index: i);
                              } else if (action == 'remove') {
                                remove(context, i);
                              }
                            },
                            itemBuilder: (_) => const [
                              PopupMenuItem(
                                value: 'edit',
                                child: Row(
                                  children: [
                                    Icon(Icons.edit_outlined, size: 17),
                                    SizedBox(width: 9),
                                    Text('编辑路径'),
                                  ],
                                ),
                              ),
                              PopupMenuItem(
                                value: 'remove',
                                child: Row(
                                  children: [
                                    Icon(
                                      Icons.remove_circle_outline,
                                      color: red,
                                      size: 17,
                                    ),
                                    SizedBox(width: 9),
                                    Text('移除', style: TextStyle(color: red)),
                                  ],
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          const SizedBox(height: 9),
          OutlinedButton.icon(
            key: const ValueKey('add-directory'),
            onPressed: () => edit(context),
            icon: const Icon(Icons.add_rounded, size: 19),
            label: const Text('添加工作目录'),
            style: OutlinedButton.styleFrom(
              foregroundColor: ink,
              side: const BorderSide(color: Color(0xffd4d6d0)),
              minimumSize: const Size(0, 44),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
          ),
          const SizedBox(height: 12),
          Text(
            requestOnly
                ? '此列表为待批准的目录变更，尚未改变实际访问权限。'
                : 'AI 仅可访问列表中的文件夹及其子目录。移除目录不会删除本地文件。',
            style: const TextStyle(color: muted, fontSize: 12, height: 1.5),
          ),
        ],
      );
      return embedded
          ? content
          : ListView(
              padding: const EdgeInsets.only(top: 24, bottom: 12),
              children: [content],
            );
    },
  );
}

/// UI-only setup proposal. Existing enrollment and real access are not changed.
class DirectorySetupPreview extends StatefulWidget {
  const DirectorySetupPreview({
    super.key,
    required this.draft,
    required this.existing,
    required this.onSave,
  });
  final DirectoryDraft draft;
  final bool existing;
  final VoidCallback onSave;
  @override
  State<DirectorySetupPreview> createState() => _DirectorySetupPreviewState();
}

class _DirectorySetupPreviewState extends State<DirectorySetupPreview> {
  bool advanced = false;
  bool saved = false;
  final state = TextEditingController();
  final proxy = TextEditingController(text: 'http://127.0.0.1:7897');
  @override
  void dispose() {
    state.dispose();
    proxy.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.only(top: 24, bottom: 12),
    children: [
      Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: soft,
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          children: [
            const Icon(Icons.laptop_mac_rounded, size: 26),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'MacBook Air',
                    style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    widget.existing ? '已配对 · 复用现有设备身份' : '新设备 · 等待所有者批准',
                    style: const TextStyle(fontSize: 12, color: muted),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
      const SizedBox(height: 20),
      DirectoryPanel(draft: widget.draft, embedded: true),
      const SizedBox(height: 16),
      InkWell(
        onTap: () => setState(() => advanced = !advanced),
        borderRadius: BorderRadius.circular(10),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 12),
          child: Row(
            children: [
              const Icon(Icons.tune_rounded, size: 18, color: muted),
              const SizedBox(width: 9),
              const Expanded(
                child: Text(
                  '高级连接配置',
                  style: TextStyle(fontSize: 13, color: muted),
                ),
              ),
              Icon(
                advanced ? Icons.expand_less : Icons.expand_more,
                color: muted,
                size: 20,
              ),
            ],
          ),
        ),
      ),
      if (advanced) ...[
        TextField(
          controller: state,
          decoration: InputDecoration(
            labelText: 'DCE 状态目录',
            hintText: widget.existing ? '复用已批准的本机配置' : '所有者批准后选择状态目录',
            border: const OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: proxy,
          decoration: const InputDecoration(
            labelText: 'HTTP 代理',
            helperText: '优先使用系统配置（预览示例）',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
      ],
      const SizedBox(height: 8),
      ListenableBuilder(
        listenable: widget.draft,
        builder: (context, _) => FilledButton(
          key: const ValueKey('save-setup'),
          onPressed: widget.draft.paths.isEmpty
              ? null
              : () {
                  widget.onSave();
                  setState(() => saved = true);
                },
          child: Text(widget.existing ? '验证并保存' : '保存并申请连接'),
        ),
      ),
      if (saved)
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Text(
            widget.existing ? '预览：配置已保存。实际授权未改变。' : '预览：已提交配置，等待所有者批准。',
            style: const TextStyle(fontSize: 12, color: muted),
          ),
        ),
    ],
  );
}
