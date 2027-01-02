import 'dart:math';
import 'dart:ui';

import 'package:flutter/material.dart';

/// What the Performance buttons show for a moment: `jank` takes long to build, `blur` long to draw, `list` builds
/// thousands of rows at once.
final ValueNotifier<String?> workload = ValueNotifier(null);

Future<void> showWorkload(String name, {Duration time = const Duration(seconds: 2)}) async {
  workload.value = name;
  await Future<void>.delayed(time);
  workload.value = null;
}

class Workload extends StatelessWidget {
  const Workload({super.key});

  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
    valueListenable: workload,
    builder: (context, name, _) => switch (name) {
      'jank' => _Spinning(builder: (turn) => HeavyBadge(turn: turn)),
      'blur' => _Spinning(builder: (turn) => BlurredStack(turn: turn)),
      'list' => const EagerList(),
      _ => const SizedBox.shrink(),
    },
  );
}

class _Spinning extends StatefulWidget {
  const _Spinning({required this.builder});

  final Widget Function(double turn) builder;

  @override
  State<_Spinning> createState() => _SpinningState();
}

class _SpinningState extends State<_Spinning> with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(vsync: this, duration: const Duration(seconds: 1))
    ..repeat();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      AnimatedBuilder(animation: _controller, builder: (context, _) => widget.builder(_controller.value));
}

/// Works out its label again in every frame, which a frame has no time for.
class HeavyBadge extends StatelessWidget {
  const HeavyBadge({super.key, required this.turn});

  final double turn;

  @override
  Widget build(BuildContext context) => SizedBox(
    height: 80,
    child: Transform.rotate(
      angle: turn * 2 * pi,
      child: Center(child: Text('π ≈ ${estimatePi(40)}')),
    ),
  );
}

/// Throws darts for [milliseconds], so it is as slow on any computer.
String estimatePi(int milliseconds) {
  final random = Random(1);
  final clock = Stopwatch()..start();
  var inside = 0;
  var thrown = 0;
  while (clock.elapsedMilliseconds < milliseconds) {
    for (var i = 0; i < 1000; i++) {
      final x = random.nextDouble();
      final y = random.nextDouble();
      if (x * x + y * y <= 1) inside++;
      thrown++;
    }
  }
  return (4 * inside / thrown).toStringAsFixed(3);
}

/// Blurs over blurs: quick to build, slow to draw.
class BlurredStack extends StatelessWidget {
  const BlurredStack({super.key, required this.turn});

  final double turn;

  @override
  Widget build(BuildContext context) => SizedBox(
    height: 400,
    child: Stack(
      children: [
        for (var i = 0; i < 24; i++)
          Positioned.fill(
            left: 12.0 * i,
            top: 30 * sin((turn + i / 24) * 2 * pi) + 30,
            child: ClipRect(
              child: BackdropFilter(
                filter: ImageFilter.blur(sigmaX: 30, sigmaY: 30),
                child: ColoredBox(color: Colors.primaries[i % Colors.primaries.length].withValues(alpha: 0.1)),
              ),
            ),
          ),
      ],
    ),
  );
}

/// Every row is built when the list appears, as in a Column, rather than the few in view.
class EagerList extends StatelessWidget {
  const EagerList({super.key});

  @override
  Widget build(BuildContext context) => Column(
    children: [
      for (var i = 0; i < 3000; i++)
        ListTile(leading: const Icon(Icons.local_cafe), title: Text('Tea $i'), subtitle: Text('\$${(i * 7.3) % 40}')),
    ],
  );
}
