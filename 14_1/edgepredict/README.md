# EdgePredict

## Мета
Побудувати локальну Edge Computing систему, яка отримує телеметрію через MQTT, виконує preprocessing, локальний ML inference, прогнозне керування, self-tuning та моніторинг продуктивності.

## Архітектура
```text
Python Universal Process Simulator
            |
            | MQTT telemetry / control
            v
      Mosquitto Broker
            |
            v
       openHAB 4.3.6
  +---------------------------+
  | MQTT Binding              |
  | Preprocessing (JS)        |
  | Linear Regression (JS)    |
  | Predictive Control (JS)   |
  | Self-Tuning (JS)          |
  | RRD4J local persistence   |
  | Basic UI dashboard        |
  +---------------------------+
```

Усі правила, модель та адаптивні параметри виконуються локально в openHAB. Зовнішні ML API та cloud connectors не використовуються.

## Модель процесу та ML
Симулятор моделює абстрактний процес зі станом process_value, цільовим значенням target_value та керуючим впливом control_output у діапазоні [-1; 1].
Лінійна модель навчається на останніх 40 прийнятих вимірюваннях методом найменших квадратів: y = b0 + b1 * t


## Preprocessing
- Відкидання нечислових та фізично неправдоподібних значень.
- Робастне видалення викидів на основі медіани та MAD.
- Min-max normalization у діапазоні [0; 1].
- Feature extraction: рухоме середнє та лінійний тренд.
- Розмір навчального вікна - 40 вимірювань.

## Self-tuning
- Adaptive threshold коригується за ковзним MAE.
- Learning rate збільшується при високій похибці та поступово зменшується при стабільній роботі.
- Controller gain адаптується відповідно до похибки прогнозу.
- П'ять послідовних перевищень adaptive threshold запускають подію retraining та збільшують model version.
- Модель перераховує коефіцієнти регресії на поточному навчальному вікні під час кожного циклу.

## Метрики

- MAE - середня абсолютна похибка прогнозу.
- RMSE - корінь із середньої квадратичної похибки.
- Prediction error - похибка останнього прогнозу.
- Outlier count - кількість відкинутих аномальних вимірювань.
- Training samples - кількість точок у навчальному вікні.
- Model version / retraining count - події перенавчання.

## 8. Встановлення та запуск (Windows + Docker Desktop)
1. Встановити Docker Desktop та запустити його.
2. Розпакувати репозиторій.
3. Відкрити папку edgepredict у VS Code.
4. У PowerShell перейти до папки проєкту.
5. Запустити: docker compose up -d --build

Перевірити контейнери: docker compose ps

Переглянути логи:
docker compose logs -f simulator
docker compose logs -f openhab
docker compose logs -f mosquitto


## Відкриття інтерфейсу
- openHAB Main UI: http://localhost:8080
- Basic UI dashboard: http://localhost:8080/basicui/app?sitemap=edgepredict


## 11. Тестування вимог

1. Перевірити надходження телеметрії в ProcessValue.
2. Переконатися, що змінюються NormalizedValue, ProcessMean і ProcessTrend.
3. Перевірити генерацію Prediction.
4. Перевірити зміну ControlOutput та зворотний вплив на симулятор.
5. Спостерігати за MAE та RMSE після накопичення вимірювань.
6. Перевірити адаптацію AdaptiveThreshold, LearningRate та ControllerGain.
7. Переконатися, що RRD4J зберігає історичні числові значення.
8. Зафіксувати скриншоти Dashboard та логів.

## ШІ
ШІ під час виконання завдання не використовувався. 
